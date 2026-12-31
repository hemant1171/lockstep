#!/usr/bin/env python3
"""
A real agent fleet, driving the live Lockstep deployment.

Everything the dashboard shows while this runs is produced by a separate OS
process calling a real model and writing to a real shared file. Nothing here
simulates an agent and nothing clicks a button on the dashboard.

The shared resource is one append-only file. Each agent appends a paragraph
written by `claude -p`. A paragraph takes several seconds to arrive and is
written in two parts (header, then body), so two agents writing at once
produce interleaved, corrupt output. The lease is what stops that, and
`--no-lease` proves it by turning the lease off.

    python3 demo/fleet.py --agents 4                # coordinated
    python3 demo/fleet.py --agents 4 --no-lease     # corrupt, on purpose
    python3 demo/fleet.py --agents 4 --vip --chaos  # preemption + a crash

Exit code is 0 only if the shared file is well-formed at the end.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("LOCKSTEP_BASE", "https://lockstep.boostx-api.workers.dev")
RESOURCE = os.environ.get("LOCKSTEP_RESOURCE", "release-notes")
PROVIDER = os.environ.get("LOCKSTEP_PROVIDER", "claude")
SHARED = Path(__file__).parent / ".build" / "release-notes.md"

# A paragraph is written as a header line, a pause, then the body. The pause is
# what a careless implementation gets away with when it is the only writer and
# what corrupts the file the moment it is not.
SPLIT_PAUSE = 0.45


def api(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=data,
        method=method,
        headers={
            "content-type": "application/json",
            # The stock urllib User-Agent is answered with a 403 HTML page by
            # the edge in front of the Worker, so the fleet names itself.
            "user-agent": "lockstep-fleet/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, _decode(r.status, r.read())
    except urllib.error.HTTPError as e:
        # 409 and 429 are real answers from this protocol, not transport faults.
        return e.code, _decode(e.code, e.read())
    except urllib.error.URLError as e:
        return 0, {"error": f"unreachable: {e.reason}"}


def _decode(status: int, raw: bytes) -> dict:
    """
    Anything in front of the Worker (a proxy, an edge error page) can answer in
    HTML. Surfacing that as a dict keeps one bad response from killing an agent.
    """
    body = (raw or b"").strip()
    if not body:
        return {}
    try:
        return json.loads(body)
    except ValueError:
        return {"error": f"non-json {status}", "body": body[:160].decode("utf-8", "replace")}


def log(agent: str, event: str, detail: str = "") -> None:
    line = f"[{time.strftime('%H:%M:%S')}] {agent:<12} {event:<18} {detail}"
    print(line, flush=True)


# --------------------------------------------------------------------- quota


def spend_token(agent: str) -> bool:
    """One model call costs one token. 429 means the gate paced us."""
    status, r = api("POST", f"/v1/quota/{PROVIDER}/take", {"agent": agent, "cost": 1})
    if status == 429:
        log(agent, "paced", f"retry in {r.get('retryAfter', 0)}ms")
        time.sleep(max(r.get("retryAfter", 1000), 250) / 1000)
        return False
    if status != 200:
        log(agent, "gate-error", f"{status} {r.get('error', '')}")
        time.sleep(1.5)
        return False
    return True


# ---------------------------------------------------------------------- work


def write_paragraph(agent: str, lease: dict | None, text: str) -> None:
    """
    The protected write. Two appends with a gap between them, each preceded by
    a fence check when we hold a lease, so a holder that was preempted
    mid-paragraph stops instead of corrupting the tail.
    """
    SHARED.parent.mkdir(parents=True, exist_ok=True)

    def guard() -> bool:
        if lease is None:
            return True
        status, _ = api("GET", f"/v1/resources/{RESOURCE}/validate?fence={lease['fence']}")
        if status != 200:
            log(agent, "fence-stale", "aborting mid-write")
            return False
        return True

    if not guard():
        return
    with SHARED.open("a") as f:
        f.write(f"\n## {agent}\n")
    time.sleep(SPLIT_PAUSE)
    if not guard():
        return
    with SHARED.open("a") as f:
        f.write(f"{text}\n")
    log(agent, "wrote", text[:52].replace("\n", " "))


def wait_for_barrier(agent: str, at: float) -> None:
    """All agents reach their write window together, so contention is not luck."""
    if at <= 0:
        return
    slack = at - time.time()
    if slack > 0:
        log(agent, "ready", f"holding {slack:.1f}s for the fleet")
        time.sleep(slack)


def ask_model(agent: str) -> str:
    """A real model call. `claude-sched` picks the account the clock allows."""
    prompt = (
        "Output exactly one sentence of at most 18 words and nothing else: no "
        "preamble, no notes, no corrections to this prompt's wording, no "
        "markdown. State one concrete risk of letting several autonomous "
        f"agents write to one file at once, specific to the role {agent!r}."
    )
    for exe in ("claude-sched", "claude"):
        try:
            out = subprocess.run(
                [exe, "-p", prompt],
                capture_output=True,
                text=True,
                timeout=120,
                # Without this the nested CLI inherits our stdin and can wait
                # on a terminal that is not there.
                stdin=subprocess.DEVNULL,
            )
        except FileNotFoundError:
            continue
        except subprocess.TimeoutExpired:
            return f"({agent}: model call timed out)"
        if out.returncode == 0 and out.stdout.strip():
            return " ".join(out.stdout.split())
        err = (out.stderr or out.stdout).strip()
        log(agent, "model-error", err[:80])
        if re.search(r"usage limit|session limit|out of credits", err, re.I):
            api("POST", f"/v1/quota/{PROVIDER}/report",
                {"agent": agent, "signal": "exhausted", "detail": err[:120]})
        elif re.search(r"rate limit|429|overloaded", err, re.I):
            api("POST", f"/v1/quota/{PROVIDER}/report",
                {"agent": agent, "signal": "throttled", "detail": err[:120]})
        return f"({agent}: model unavailable)"
    return f"({agent}: no claude binary on PATH)"


# -------------------------------------------------------------------- agent


def run_agent(agent: str, lane: str, rounds: int, use_lease: bool,
              barrier: float = 0.0) -> None:
    for n in range(rounds):
        for attempt in range(40):
            if spend_token(agent):
                break
        else:
            log(agent, "gate-gave-up", f"round {n + 1}")
            return

        text = ask_model(agent)
        wait_for_barrier(agent, barrier) if n == 0 else None

        if not use_lease:
            log(agent, "write-unguarded", f"round {n + 1}")
            write_paragraph(agent, None, text)
            time.sleep(random.uniform(0.2, 0.6))
            continue

        lease = acquire(agent, lane, f"writing section {n + 1}/{rounds}")
        if lease is None:
            log(agent, "gave-up", f"round {n + 1}")
            continue

        stop = threading.Event()
        beat = threading.Thread(target=heartbeat_loop, args=(agent, lease, stop), daemon=True)
        beat.start()
        try:
            write_paragraph(agent, lease, text)
        finally:
            stop.set()
            api("POST", f"/v1/resources/{RESOURCE}/release",
                {"leaseId": lease["leaseId"], "fence": lease["fence"], "agent": agent})
            log(agent, "released", f"fence {lease['fence']}")
        time.sleep(random.uniform(0.3, 0.9))


def acquire(agent: str, lane: str, intent: str, budget_s: float = 90.0) -> dict | None:
    ticket = None
    deadline = time.time() + budget_s
    while time.time() < deadline:
        body = {"agent": agent, "lane": lane, "ttlMs": 15000, "intent": intent}
        if ticket:
            body["ticket"] = ticket
        _, r = api("POST", f"/v1/resources/{RESOURCE}/acquire", body)
        if r.get("granted"):
            log(agent, "granted", f"fence {r['fence']}")
            return r
        ticket = r.get("ticket", ticket)
        log(agent, "queued", f"position {r.get('position')} behind {r.get('heldBy')}")
        time.sleep(0.8)
    return None


def heartbeat_loop(agent: str, lease: dict, stop: threading.Event) -> None:
    while not stop.wait(4.0):
        status, r = api("POST", f"/v1/resources/{RESOURCE}/heartbeat",
                        {"leaseId": lease["leaseId"], "fence": lease["fence"], "agent": agent})
        if status != 200:
            log(agent, "lease-lost", r.get("reason", ""))
            return
        if r.get("yieldRequested"):
            log(agent, "yield-asked", "finishing current unit")
            return


# -------------------------------------------------------------------- check


HEADER = re.compile(r"^## (\S+)$")


def verify() -> tuple[bool, list[str]]:
    """
    Two different faults live in this file and only one of them is the
    arbiter's job.

    INTERLEAVING is a body line that is not under its own header: another
    agent's write landed between a header and its body. That is exactly what
    mutual exclusion exists to prevent, so any occurrence is a failure.

    TRUNCATION is a header with no body: one agent started a section and never
    finished it, because it was killed or because its fence went stale
    mid-write and it stopped rather than corrupt the tail. A lease cannot
    prevent this — it is a durability gap, disclosed, not a bug in the lock.
    An aborted write is the correct behaviour for a preempted holder.
    """
    if not SHARED.exists():
        return False, ["no shared file was written"]
    lines = [l for l in SHARED.read_text().splitlines() if l.strip()]
    interleaved: list[str] = []
    truncated: list[str] = []
    i = 0
    while i < len(lines):
        m = HEADER.match(lines[i])
        if not m:
            interleaved.append(f"orphan body at line {i + 1}: {lines[i][:60]}")
            i += 1
            continue
        if i + 1 >= len(lines) or HEADER.match(lines[i + 1]):
            truncated.append(m.group(1))
            i += 1
            continue
        i += 2

    notes = [f"interleaved: {n}" for n in interleaved]
    notes += [f"truncated (crash or aborted write): {n}" for n in truncated]
    # Only interleaving is the arbiter's failure.
    return not interleaved, notes


# --------------------------------------------------------------------- main


def selftest() -> int:
    """
    Guards the checker, which has been wrong twice: once reporting a crash
    stump as corruption, once with a double-escaped header pattern that made
    every header look like an orphan body. A checker that cannot tell a clean
    run from a corrupt one makes every other number in this demo worthless.
    """
    cases = [
        ("clean", "## a\nbody a\n## b\nbody b\n", True, 0),
        ("interleaved", "## a\n## b\nbody a\nbody b\n", False, 2),
        ("crash stump only", "## a\n## b\nbody b\n", True, 1),
        ("single clean section", "## a\nbody a\n", True, 0),
        ("trailing stump", "## a\nbody a\n## b\n", True, 1),
    ]
    original = SHARED.read_text() if SHARED.exists() else None
    failures = 0
    try:
        for name, text, want_ok, want_notes in cases:
            SHARED.parent.mkdir(parents=True, exist_ok=True)
            SHARED.write_text(text)
            ok, notes = verify()
            bad = ok is not want_ok or len(notes) != want_notes
            failures += bad
            print(f"  {'FAIL' if bad else 'ok  '} {name}: ok={ok} notes={len(notes)} "
                  f"(want ok={want_ok} notes={want_notes})")
    finally:
        if original is None:
            SHARED.unlink(missing_ok=True)
        else:
            SHARED.write_text(original)
    print("selftest:", "passed" if not failures else f"{failures} FAILED")
    return 1 if failures else 0


def kill_the_holder(procs: list[tuple[str, subprocess.Popen]], deadline: float) -> None:
    """
    Kill an agent *while it holds the lease*, which is the only way the crash
    proves anything: killing a waiter just removes a waiter. So we read the
    live arbiter until it names a holder we actually own, then SIGKILL that
    process with no release and no final heartbeat, exactly as a crashed box
    behaves. The lease is then reaped on TTL and the queue moves on.
    """
    owned = {name: proc for name, proc in procs}
    while time.time() < deadline:
        _, st = api("GET", f"/v1/resources/{RESOURCE}/status")
        holder = (st.get("holder") or {}).get("agent")
        proc = owned.get(holder)
        if proc is not None and proc.poll() is None:
            log("fleet", "chaos", f"SIGKILL {holder} while it holds fence {st.get('fence')}")
            os.kill(proc.pid, signal.SIGKILL)
            return
        time.sleep(0.4)
    log("fleet", "chaos-missed", "no holder to kill before the deadline")


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--agents", type=int, default=4)
    p.add_argument("--rounds", type=int, default=1)
    p.add_argument("--no-lease", action="store_true", help="skip the arbiter, to show the damage")
    p.add_argument("--vip", action="store_true", help="an on-call agent preempts the queue")
    p.add_argument("--chaos", action="store_true", help="kill one agent while it holds the lease")
    p.add_argument("--fresh", action="store_true", help="truncate the shared file first")
    args = p.parse_args()

    if args.fresh and SHARED.exists():
        SHARED.unlink()

    barrier_at = time.time() + float(os.environ.get("FLEET_BARRIER_S", 25))
    names = [f"scribe-{i + 1}" for i in range(args.agents)]
    procs: list[tuple[str, subprocess.Popen]] = []
    self_path = Path(__file__).resolve()

    def spawn(agent: str, lane: str) -> None:
        cmd = [sys.executable, str(self_path), "--worker", agent, "--lane", lane,
               "--rounds", str(args.rounds), "--barrier", f"{barrier_at:.3f}"]
        if args.no_lease:
            cmd.append("--no-lease")
        procs.append((agent, subprocess.Popen(cmd)))

    for name in names:
        spawn(name, "bot")
        time.sleep(0.15)

    if args.vip:
        time.sleep(3.0)
        log("fleet", "vip-join", "on-call agent needs the resource now")
        spawn("oncall", "vip")

    if args.chaos:
        kill_the_holder(procs, deadline=barrier_at + 40.0)

    for _, proc in procs:
        proc.wait()

    print("\n--- shared file check ---")
    good, notes = verify()
    for n in notes:
        print(f"  {n}")
    _, st = api("GET", f"/v1/resources/{RESOURCE}/status")
    print(f"arbiter: holder={(st.get('holder') or {}).get('agent')} "
          f"queue={len(st.get('queue') or [])} fence={st.get('fence')}")
    print("RESULT:", "no interleaving" if good else "INTERLEAVED — mutual exclusion failed")
    return 0 if good else 1


def worker_main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--worker", required=True)
    p.add_argument("--lane", default="bot")
    p.add_argument("--rounds", type=int, default=1)
    p.add_argument("--no-lease", action="store_true")
    p.add_argument("--barrier", type=float, default=0.0)
    args = p.parse_args()
    run_agent(args.worker, args.lane, args.rounds, not args.no_lease, args.barrier)
    return 0


if __name__ == "__main__":
    sys.exit(
        selftest() if "--selftest" in sys.argv
        else worker_main() if "--worker" in sys.argv
        else main()
    )
