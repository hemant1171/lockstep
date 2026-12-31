# The fleet: real agents against the live deployment

`fleet.py` is the end-to-end proof. Every line the dashboard shows while it runs
comes from a separate OS process that called a real model and wrote to a real
file. Nothing simulates an agent and nothing clicks a button on the dashboard.

## The setup

The shared resource is one append-only Markdown file. Each agent appends a
section written by `claude -p`. A section is written in two parts — the header
line, a 450 ms pause, then the body — because that pause is what a careless
implementation gets away with while it is the only writer, and what destroys
the file the moment it is not.

All agents fetch their text first, then hold at a wall-clock barrier, so every
process reaches its write window in the same instant on every run. Contention
is arranged, not hoped for.

Switching the arbiter off (`--no-lease`) changes one thing: whether the write
is wrapped in a lease. Same processes, same barrier, same model calls.

## Measured, 31 December 2026, 15:06–15:07 IST

Against `https://lockstep.boostx-api.workers.dev`, four agents, one round each.

| Run | Command | Result |
|---|---|---|
| Arbiter off | `--agents 4 --no-lease` | **INTERLEAVED** — 3 orphan bodies, 3 truncated sections |
| Arbiter on | `--agents 4 --vip --chaos` | **No interleaving** — 1 truncated section, from the agent killed mid-write |

The second run also showed, in the live ledger:

- `scribe-3` granted fence 11, then `SIGKILL scribe-3 while it holds fence 11`
  — no release, no final heartbeat, exactly as a crashed box behaves.
- The lease reaped on TTL about nine seconds later, and `oncall` promoted.
- `oncall`, arriving last, granted ahead of three agents already queued: the
  VIP lane.
- Then strict arrival order — fences 13, 14, 15 — and every surviving agent
  with exactly one clean section.

## What the lease does not do

The surviving truncated section is not a bug in the lock. A lease gives mutual
exclusion; it cannot make a half-finished write atomic. When an agent dies
between its two appends, its stump stays in the file.

The checker reports these as two different faults on purpose:

- **Interleaving** — a body line under someone else's header. Mutual exclusion
  exists to prevent this, so any occurrence is a failure and the run exits 1.
- **Truncation** — a header with no body. A crash, or a holder that found its
  fence stale mid-write and stopped rather than corrupt the tail. Aborting is
  the correct behaviour for a preempted holder. Disclosed, not fixed.

Closing it needs the write itself to be atomic — a staged temp file and a
rename under the lease, or a journal the next holder completes. Lockstep
brokers access; it does not make a careless writer careful.

## Running it

```bash
python3 demo/fleet.py --selftest                      # guards the checker
python3 demo/fleet.py --agents 4 --no-lease --fresh   # corrupt, on purpose
python3 demo/fleet.py --agents 4 --vip --chaos --fresh
```

`LOCKSTEP_BASE` points it at another deployment; `FLEET_BARRIER_S` sets how
long agents hold before writing together (default 25 s, enough for the model
calls to land).

Each agent spends one token from the shared quota gate before every model call,
so a fleet that outruns the provider's limit is paced by the gate rather than
by a limiter inside each process.
