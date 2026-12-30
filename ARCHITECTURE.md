# Architecture

## Shape

```
        agents (any language, plain HTTP)
                 │
                 ▼
        ┌──────────────────┐   stateless, runs everywhere
        │  Worker router   │   holds no state, makes no decisions
        └────────┬─────────┘
                 │ RPC
      ┌──────────┴───────────┐
      ▼                      ▼
┌──────────────┐      ┌──────────────┐
│ResourceArbiter│      │  QuotaGate   │
│ per resource  │      │ per provider │
│ SQLite+alarm  │      │   SQLite     │
└──────────────┘      └──────────────┘
      │
      └── WebSocket ──► dashboard
```

One `ResourceArbiter` instance per resource name. One `QuotaGate` per provider. The router is
stateless and decides nothing.

## The ordering argument

A Durable Object instance is unique per name across the whole network and processes one request at
a time. So for a given resource, every `acquire`, `heartbeat`, `release`, `validate` and alarm is
totally ordered with no lock of our own.

That is the entire concurrency design. Everything else is bookkeeping on top of a serial log of
operations — which is why the arbiter code has no mutexes, no compare-and-swap loops and no retry
logic in it.

## State

All of it in the object's own SQLite, so it survives eviction and restart:

| Table | Holds |
|---|---|
| `holder` | at most one row — the current lease |
| `queue` | waiters, `seq` gives arrival order, `lane` gives priority |
| `ledger` | append-only event log, trimmed to the last 200 |
| `meta` | the fence counter |

The fence counter lives in SQLite rather than in a field on the object, because a field is lost on
eviction and a reused fence would defeat the whole mechanism.

## Lease lifecycle

```
            acquire
               │
       ┌───────┴────────┐
    free?              held?
       │                 │
     GRANT            ENQUEUE ──► (VIP behind a bot?) ──► request yield
       │                                                        │
       ▼                                                        ▼
    HOLDING ◄── heartbeat extends TTL          holder sees shouldYield at
       │                                        its next unit boundary
       ├── release ──────────────► PROMOTE next waiter
       ├── TTL elapsed ─────────► EXPIRE, promote      (crash recovery)
       └── yield grace blown ───► EXPIRE, promote      (uncooperative holder)
```

### Cooperative preemption

A preemption that interrupts a holder mid-write is not a feature, it is data corruption with
extra steps. So preemption here is a *request*: `yield_requested` is set on the lease, and the
holder learns about it in the return value of its next heartbeat — which it sends between units of
work, never during one. It then finishes the unit in flight and releases with
`outcome: "yielded"`, rejoining the back of the queue with its remaining work.

The grace period is what stops this being merely advisory. If the holder has not released within
`YIELD_GRACE_MS` (10s), the alarm force-expires it. Cooperation is the fast path; the deadline is
the guarantee.

### Expiry, and why fencing is not optional

A TTL alone creates the classic race:

```
holder          arbiter         new holder
  │                │                │
  ├─ work ────────►│                │
  │  (GC pause)    ├── TTL expires  │
  │                ├── grants ─────►│
  │                │                ├─ writes
  ├─ write ───────►│                │          ← two writers, one resource
```

Every grant carries a monotonic fence. The holder presents it on every call, and a proxy in front
of the real resource calls `validate(fence)` before letting a write through. A fence that is not the
holder's current one is refused. The paused holder wakes up, finds its token stale, and stops —
which is the difference between a lease that is safe to expire and one that is not.

`validate` reports *why* it refused, because the two reasons need different handling and reading
them as one produced a real bug: `superseded` means somebody else holds the resource now, so the
caller should go back to the queue; `no-holder` means that grant is simply over and nothing holds
it, so the caller should acquire afresh. Collapsing them had the dashboard announce that a write
had been overtaken by the very fence it was carrying.

`reapIfOverdue` runs on every entry point, not just in the alarm, so a caller never observes a
lease that is past its deadline just because the alarm has not fired yet.

### Fairness

`ORDER BY (lane = 'vip') DESC, seq ASC`. VIPs first, then arrival order within a lane. A waiter is
keyed by agent identity, so an agent that retries, restarts or loses its ticket keeps the place it
already earned instead of taking a second slot and starving its peers.

A promoted waiter is granted the TTL *it* asked for, not the default — otherwise a short-lived
agent that crashes would hold the resource for the default window.

## The quota gate

A lease stops two agents touching one resource. It does nothing about ten agents discovering, one
by one, that the shared subscription is spent.

The gate turns one agent's discovery into a fleet-wide decision, and keeps the two provider
failures distinct:

| Signal | Means | Back-off | Alert |
|---|---|---|---|
| `throttled` | going too fast this second | ~3 min | none — this is normal |
| `exhausted` | credit for the window is gone | ~1 hour | once, to a human |

Two rules that matter more than they look:

- **Exhaustion outranks throttling.** A throttle report must not shorten a standing exhaustion
  back-off, or one agent's 429 reopens the gate an hour early and the fleet piles back into a
  limit that has not moved.
- **A success reopens a throttle but not an exhaustion.** A stray success does not buy back a
  spent window.

During a back-off `check()` returns immediately with no network call, which is the actual saving:
the agent never opens a browser or builds a prompt.

### Pacing, not just mopping up

Everything above is a reaction — it limits the damage after a limit is hit. `take()` is the
proactive half: a token bucket per provider, refilled continuously by elapsed time rather than by
a timer, so there is nothing to catch up after an eviction and no tick to miss.

It matters that the bucket is **shared**. A rate limiter inside each agent gives every process its
own burst, so ten agents at "10 per minute" produce a hundred. One Durable Object per provider
means one allowance, drawn down by whoever asks first.

A refusal returns `retryAfter` computed from the actual shortfall and rate, so a backed-up fleet
spreads out instead of every agent retrying on the same one-second timer.

Two orderings worth stating:

- **A closed gate outranks the bucket.** There is no point pacing politely into a window that is
  already spent, so `take()` checks state before tokens and says which refused it.
- **A 429 halves the rate.** The provider has just told us our pace is wrong; resuming at exactly
  that pace would earn the same answer. The rate floors at 6/min and is restored by `configure()`.

What is deliberately missing: per-agent fairness inside the bucket. A noisy agent can currently
drink the fleet's allowance. Weighted draw per agent is the obvious next step, and the ledger
already records who took what.

## Failure handling

| Failure | Behaviour |
|---|---|
| Holder crashes | TTL elapses, lease reaped, next waiter promoted, event in the ledger |
| Holder pauses then wakes | Fence is stale, its heartbeat returns `ok: false`, its writes are refused |
| Holder ignores a yield | Force-expired after the grace period |
| Agent retries `acquire` | Idempotent by ticket and by agent identity — no duplicate queue slot |
| Agent asks while already holding | Gets its own live lease back rather than deadlocking behind itself |
| Object evicted | State is in SQLite; the alarm is durable; WebSockets hibernate and resume |
| Dashboard disconnects | Reconnects and receives a full snapshot on open |
| Provider throttles / is spent | Quota gate, above |

## Scale

Contention is per resource, and each resource is its own object, so N resources scale out to N
independent serialization points with no shared bottleneck — adding resources adds throughput
rather than consuming a shared lock table. The limit on any single resource is the write
throughput of one object, which is the correct limit: a resource that cannot be shared cannot be
sharded either.

The router is stateless and runs at every edge location.

## What is deliberately not here

- **No cross-resource transactions.** Acquiring two resources atomically needs ordered acquisition
  and deadlock detection. Out of scope, and pretending otherwise would be the dishonest part.
- **No authentication.** A deployment would put an API token on the router. Left out so the live
  demo is open to judges.
- **The ledger is trimmed to 200 entries.** Production would stream to an analytics sink before
  trimming.
