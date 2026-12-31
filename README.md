# Lockstep

A contention arbiter for autonomous agent fleets.

Every agent fleet eventually shares something that cannot be shared: one logged-in browser
session, one rate-limited API key, one GPU, one phone number, one subscription quota. Two agents
reaching for it at the same moment produce interleaved sessions, stolen tabs, half-written posts
and burned credit.

The usual fix is an ad-hoc mutex, and it fails in the same three ways every time:

- **It has no way to hand back.** A lock held by a long job blocks a human who needs the browser
  *now*, so somebody kills the process and corrupts whatever was in flight.
- **It leaks on crash.** A holder that dies keeps the lock forever, or the lock has a timeout and
  the holder wakes up mid-request to overwrite whoever replaced it.
- **It solves the wrong scarcity.** It serialises access but does nothing about a fleet that has
  collectively run out of credit, so ten agents retry a hard limit all window long.

Lockstep is the broker that fixes all three.

**Live:** see the deployment URL in the submission. Press *Start 3 agents*.
Everything on that page is real — the agents are HTTP clients against the live API, the queue and
ledger stream from the arbiter over a WebSocket, and nothing is simulated.

## What it guarantees

| Guarantee | How | Test |
|---|---|---|
| At most one holder per resource | One Durable Object instance per resource name; the runtime runs one request at a time | `mutual exclusion` |
| No agent starves | FIFO by arrival within a lane | `FIFO fairness` |
| A yield never lands mid-write | The holder is *asked* to yield and finds out at its own next unit boundary | `cooperative preemption` |
| A human never waits on a bot | VIP lane preempts; grace period, then force-expiry | `puts a human ahead of bots` |
| A crashed holder frees the resource | TTL + heartbeat, reaped by alarm and on every read | `crash recovery` |
| A zombie's late write is refused | Monotonic fencing token, checked on every call | `fencing` |
| A fleet backs off a hard limit once | Shared quota gate separating throttle from exhaustion | `quota gate` |
| A fleet paces itself before hitting a limit | One shared token bucket per provider, not one per process | `paces the fleet`, `shares one allowance` |
| The pace adapts to reality | A 429 halves the rate rather than resuming the speed that failed | `slows its own pace` |

```
npm install
npm test        # 28 tests, the guarantees above
npm run dev     # http://localhost:8787
npm run deploy
```

Tests prove the guarantees in isolation. `demo/fleet.py` proves them against
the live deployment with real agents: separate OS processes, real `claude -p`
calls, one real shared file. Switching the arbiter off is one flag, and it
corrupts the file every time.

```bash
python3 demo/fleet.py --agents 4 --no-lease --fresh   # INTERLEAVED
python3 demo/fleet.py --agents 4 --vip --chaos --fresh # no interleaving
```

Measured results and what the lease deliberately does *not* fix are in
[demo/FLEET.md](demo/FLEET.md).

## The API

```http
POST /v1/resources/:name/acquire     { agent, lane?, ttlMs?, intent?, ticket? }
POST /v1/resources/:name/heartbeat   { leaseId, fence, intent? }   -> { ok, shouldYield, ... }
POST /v1/resources/:name/release     { leaseId, fence, outcome? }
POST /v1/resources/:name/drain
GET  /v1/resources/:name/status
GET  /v1/resources/:name/validate?fence=N   -> 200 valid / 409 { reason }
GET  /v1/resources/:name/stream      (WebSocket, pushes status on every change)

GET  /v1/quota/:provider/check       -> { state: ok | throttled | exhausted, ... }
POST /v1/quota/:provider/take        { agent, cost? }   -> 200 allowed / 429 wait
GET  /v1/quota/:provider/budget      -> { tokens, burst, ratePerMin, state }
POST /v1/quota/:provider/configure   { ratePerMin, burst? }
POST /v1/quota/:provider/report      { agent, signal, detail? }
GET  /v1/quota/:provider/history
```

An agent's whole loop is six lines:

```js
const lease = await acquire({ agent: "redditAgent", ttlMs: 30_000 });
for (const unit of work) {
  await doOneUnit(unit);                    // never interrupted
  const hb = await heartbeat(lease);
  if (!hb.ok) return;                       // fenced out — stop, do not write
  if (hb.shouldYield) return release(lease, "yielded");
}
await release(lease, "done");
```

Spending a shared quota is two lines:

```js
const t = await take({ agent: "redditAgent" });
if (!t.ok) return waitUntil(t.retryAfter);   // paced, or the window is spent
```

The only discipline Lockstep asks of an agent is that it checks in **between** units of work
rather than mid-write. Everything else — fairness, expiry, preemption, fencing — is the arbiter's
problem.

## Why Durable Objects

The correctness argument rests on one property: there is exactly one Durable Object instance per
name, globally, and it handles one request at a time. `getByName("chrome:antara")` *is* the
serialization point. No lock table, no Lua script, no consensus round.

The alternatives all leak:

- **Workers + KV** — eventually consistent with no ordering. Two agents read "free" in the same
  instant and both write "mine", and both believe it.
- **Redis `SETNX` + TTL** — works, but is a second service to run, and the classic expiry race
  needs a fencing token bolted on anyway. Lockstep issues one natively.
- **Postgres row lock** — correct, but a held transaction per waiting agent, and no path to
  "ask the holder to stand down".

Alarms give TTL expiry without a polling loop. SQLite in the object gives a durable ledger next to
the state it describes. WebSocket hibernation lets an idle dashboard cost nothing while still
receiving the next event. Details in [ARCHITECTURE.md](ARCHITECTURE.md).

## Layout

```
src/protocol.ts   wire types, shared by arbiter, router and clients
src/arbiter.ts    ResourceArbiter — one instance per scarce resource
src/quota.ts      QuotaGate — one instance per shared provider quota
src/index.ts      stateless Worker router
test/             the guarantees above, as tests
public/index.html live dashboard and demo driver
```

## Built for the Zyrelyx Global AI Hackathon

Written 29–31 December 2026, inside the 1–31 December build window. Solo entry.

**Prior art, stated plainly.** The author maintains a private automation toolkit that contains a
browser-lease helper for a related problem. No code from it is in this repository; Lockstep was
written from scratch for this hackathon, and its design goes considerably further — cooperative
preemption, fencing tokens, VIP lanes and the quota gate have no counterpart there. The problem is
a general distributed-systems one, and the solutions here are the standard literature ones
(Lamport on mutual exclusion, Kleppmann on fencing tokens) applied to agent fleets.

Third-party code: Cloudflare Workers runtime and `wrangler`, `vitest` with
`@cloudflare/vitest-plugin`, TypeScript. No pre-trained models or external APIs are called.

MIT licensed.
