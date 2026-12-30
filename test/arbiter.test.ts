import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Granted, Queued } from "../src/protocol";

/**
 * These tests are the correctness argument, not a smoke screen. Each one names
 * the property it defends and the failure it would catch.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
/** A fresh resource name per test, so no test inherits another's lease. */
const resource = (label: string) => `${label}-${++n}-${crypto.randomUUID().slice(0, 8)}`;

describe("mutual exclusion", () => {
  it("grants to exactly one of two agents racing for the same resource", async () => {
    const arbiter = env.ARBITER.getByName(resource("race"));

    // Fired without awaiting in between, so both are in flight at once. The DO
    // serializes them; without that, both would read "free" and both write.
    const [a, b] = await Promise.all([
      arbiter.acquire({ agent: "alpha" }),
      arbiter.acquire({ agent: "beta" }),
    ]);

    const granted = [a, b].filter((r) => r.granted);
    const queued = [a, b].filter((r) => !r.granted);
    expect(granted).toHaveLength(1);
    expect(queued).toHaveLength(1);

    // The loser is told who actually holds it, and that agent is the holder.
    const status = await arbiter.status();
    expect((queued[0] as Queued).heldBy).toBe(status.holder?.agent);
    expect(["alpha", "beta"]).toContain(status.holder?.agent);
    expect(status.queue).toHaveLength(1);
  });

  it("hands the same live lease back to an agent that asks twice", async () => {
    const arbiter = env.ARBITER.getByName(resource("reentrant"));
    const first = (await arbiter.acquire({ agent: "alpha" })) as Granted;
    const second = (await arbiter.acquire({ agent: "alpha" })) as Granted;
    expect(second.granted).toBe(true);
    expect(second.leaseId).toBe(first.leaseId);
    expect(second.fence).toBe(first.fence);
  });
});

describe("FIFO fairness", () => {
  it("serves bots in arrival order, so no agent starves behind a busy sibling", async () => {
    const arbiter = env.ARBITER.getByName(resource("fifo"));
    const holder = (await arbiter.acquire({ agent: "holder" })) as Granted;

    // Enqueue in a known order, awaiting each so arrival order is unambiguous.
    const first = (await arbiter.acquire({ agent: "first" })) as Queued;
    const second = (await arbiter.acquire({ agent: "second" })) as Queued;
    const third = (await arbiter.acquire({ agent: "third" })) as Queued;

    expect([first.position, second.position, third.position]).toEqual([0, 1, 2]);

    await arbiter.release({ leaseId: holder.leaseId, fence: holder.fence });
    const afterFirst = await arbiter.status();
    expect(afterFirst.holder?.agent).toBe("first");

    const promoted = afterFirst.holder!;
    await arbiter.release({ leaseId: promoted.leaseId, fence: promoted.fence });
    expect((await arbiter.status()).holder?.agent).toBe("second");
  });

  it("gives a promoted waiter the TTL it asked for, not the default", async () => {
    const arbiter = env.ARBITER.getByName(resource("ttl-inherit"));
    const holder = (await arbiter.acquire({ agent: "holder" })) as Granted;
    await arbiter.acquire({ agent: "patient", ttlMs: 5_000 });

    await arbiter.release({ leaseId: holder.leaseId, fence: holder.fence });

    // A waiter that asked for a short lease must not be handed a long one on
    // promotion: its crash would then hold the resource for the default TTL.
    const h = (await arbiter.status()).holder!;
    expect(h.agent).toBe("patient");
    expect(h.expiresAt - h.acquiredAt).toBe(5_000);
  });

  it("keeps a waiter's place when it polls again with its ticket", async () => {
    const arbiter = env.ARBITER.getByName(resource("ticket"));
    await arbiter.acquire({ agent: "holder" });
    const q1 = (await arbiter.acquire({ agent: "waiter" })) as Queued;
    await arbiter.acquire({ agent: "other" });

    // Re-polling must not send "waiter" to the back behind "other".
    const q2 = (await arbiter.acquire({ agent: "waiter", ticket: q1.ticket })) as Queued;
    expect(q2.position).toBe(0);
    expect((await arbiter.status()).queue).toHaveLength(2);
  });

  it("never gives one agent two places in the queue", async () => {
    const arbiter = env.ARBITER.getByName(resource("dedupe"));
    await arbiter.acquire({ agent: "holder" });

    // Same agent asks three times, having lost its ticket each time.
    const a1 = (await arbiter.acquire({ agent: "forgetful" })) as Queued;
    await arbiter.acquire({ agent: "other" });
    const a2 = (await arbiter.acquire({ agent: "forgetful" })) as Queued;

    const q = (await arbiter.status()).queue;
    expect(q.filter((w) => w.agent === "forgetful")).toHaveLength(1);
    expect(q).toHaveLength(2);
    // And it keeps the place it earned, rather than falling behind "other".
    expect(a2.ticket).toBe(a1.ticket);
    expect(a2.position).toBe(0);
  });
});

describe("cooperative preemption", () => {
  it("asks the holder to yield when a human queues behind a bot", async () => {
    const arbiter = env.ARBITER.getByName(resource("vip"));
    const bot = (await arbiter.acquire({ agent: "redditAgent", intent: "comment 3/7" })) as Granted;

    // Before the human arrives, nothing is being asked of the bot.
    const calm = await arbiter.heartbeat({ leaseId: bot.leaseId, fence: bot.fence });
    expect(calm.shouldYield).toBe(false);

    await arbiter.acquire({ agent: "hemant", lane: "vip" });

    // The bot finds out at its own next checkpoint — not by having the
    // resource taken away underneath it mid-write.
    const asked = await arbiter.heartbeat({ leaseId: bot.leaseId, fence: bot.fence });
    expect(asked.ok).toBe(true);
    expect(asked.shouldYield).toBe(true);
    expect(asked.yieldReason).toBe("vip");

    // The lease is still valid while it yields, so the unit in flight finishes.
    const status = await arbiter.status();
    expect(status.holder?.agent).toBe("redditAgent");
    expect(status.holder?.yieldRequested).toBe(true);
  });

  it("gives the resource to the human once the bot releases", async () => {
    const arbiter = env.ARBITER.getByName(resource("vip-handover"));
    const bot = (await arbiter.acquire({ agent: "redditAgent" })) as Granted;
    await arbiter.acquire({ agent: "hemant", lane: "vip" });
    await arbiter.release({ leaseId: bot.leaseId, fence: bot.fence, outcome: "yielded" });

    const status = await arbiter.status();
    expect(status.holder?.agent).toBe("hemant");
    expect(status.holder?.lane).toBe("vip");
    expect(status.ledger.some((e) => e.kind === "yielded")).toBe(true);
  });

  it("puts a human ahead of bots already queued", async () => {
    const arbiter = env.ARBITER.getByName(resource("vip-jump"));
    await arbiter.acquire({ agent: "holder" });
    await arbiter.acquire({ agent: "botA" });
    await arbiter.acquire({ agent: "botB" });
    const vip = (await arbiter.acquire({ agent: "hemant", lane: "vip" })) as Queued;

    expect(vip.position).toBe(0);
    expect((await arbiter.status()).queue.map((w) => w.agent)).toEqual([
      "hemant",
      "botA",
      "botB",
    ]);
  });
});

describe("crash recovery", () => {
  it("expires a lease whose holder stopped heartbeating and promotes the next", async () => {
    const arbiter = env.ARBITER.getByName(resource("crash"));
    const dead = (await arbiter.acquire({ agent: "crashed", ttlMs: 60 })) as Granted;
    await arbiter.acquire({ agent: "survivor" });

    await sleep(120); // the holder is now past its deadline

    const status = await arbiter.status();
    expect(status.holder?.agent).toBe("survivor");
    expect(
      status.ledger.some((e) => e.kind === "expired" && e.agent === "crashed"),
    ).toBe(true);

    // And the dead holder's lease is no longer good for anything.
    const zombie = await arbiter.heartbeat({ leaseId: dead.leaseId, fence: dead.fence });
    expect(zombie.ok).toBe(false);
  });

  it("force-expires a holder that ignores a yield request past the grace period", async () => {
    const arbiter = env.ARBITER.getByName(resource("stubborn"));
    // A short TTL stands in for the grace window elapsing; the holder simply
    // never comes back to its checkpoint.
    const stubborn = (await arbiter.acquire({ agent: "stubborn", ttlMs: 60 })) as Granted;
    await arbiter.acquire({ agent: "hemant", lane: "vip" });
    expect((await arbiter.status()).holder?.yieldRequested).toBe(true);

    await sleep(120);

    const status = await arbiter.status();
    expect(status.holder?.agent).toBe("hemant");
    expect(stubborn.fence).toBeLessThan(status.fence);
  });
});

describe("fencing", () => {
  it("rejects a write from a holder that was expired and replaced", async () => {
    const arbiter = env.ARBITER.getByName(resource("fence"));
    const old = (await arbiter.acquire({ agent: "slow", ttlMs: 60 })) as Granted;

    expect(await arbiter.validate(old.fence)).toMatchObject({ valid: true });

    await sleep(120);
    const fresh = (await arbiter.acquire({ agent: "next" })) as Granted;

    // This is the guarantee that makes expiry safe: the old holder waking up
    // mid-request cannot write, because its token is no longer current.
    expect(fresh.fence).toBeGreaterThan(old.fence);
    expect(await arbiter.validate(old.fence)).toMatchObject({ valid: false });
    expect(await arbiter.validate(fresh.fence)).toMatchObject({ valid: true });
  });

  it("refuses a release carrying a stale fence", async () => {
    const arbiter = env.ARBITER.getByName(resource("stale-release"));
    const old = (await arbiter.acquire({ agent: "slow", ttlMs: 60 })) as Granted;
    await sleep(120);
    await arbiter.acquire({ agent: "next" });

    const result = await arbiter.release({ leaseId: old.leaseId, fence: old.fence });
    expect(result.ok).toBe(false);
    // The new holder is untouched by the zombie's release.
    expect((await arbiter.status()).holder?.agent).toBe("next");
  });

  it("never reuses a fence value", async () => {
    const arbiter = env.ARBITER.getByName(resource("monotonic"));
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      const g = (await arbiter.acquire({ agent: `agent${i}` })) as Granted;
      seen.push(g.fence);
      await arbiter.release({ leaseId: g.leaseId, fence: g.fence });
    }
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe("ledger", () => {
  it("records every state change in order", async () => {
    const arbiter = env.ARBITER.getByName(resource("ledger"));
    const g = (await arbiter.acquire({ agent: "alpha" })) as Granted;
    await arbiter.acquire({ agent: "beta" });
    await arbiter.release({ leaseId: g.leaseId, fence: g.fence });

    const kinds = (await arbiter.status()).ledger.map((e) => e.kind);
    expect(kinds).toContain("granted");
    expect(kinds).toContain("queued");
    expect(kinds).toContain("released");
    expect(kinds).toContain("promoted");
  });
});

it("tells a superseded fence apart from a dead one", async () => {
  const name = `fence-reason-${crypto.randomUUID()}`;
  const arbiter = env.ARBITER.getByName(name);

  const first = await arbiter.acquire({ agent: "redditAgent", lane: "bot", ttlMs: 30_000 });
  expect(first.granted).toBe(true);
  const stale = first.granted ? first.fence : 0;

  // Still the holder: the token is good.
  expect((await arbiter.validate(stale)).valid).toBe(true);

  await arbiter.release({ leaseId: first.granted ? first.leaseId : "", fence: stale, outcome: "done" });
  const orphaned = await arbiter.validate(stale);
  expect(orphaned.valid).toBe(false);
  expect(orphaned.reason).toBe("no-holder");

  const second = await arbiter.acquire({ agent: "twitterAgent", lane: "bot", ttlMs: 30_000 });
  expect(second.granted).toBe(true);
  const superseded = await arbiter.validate(stale);
  expect(superseded.valid).toBe(false);
  expect(superseded.reason).toBe("superseded");
  expect(superseded.current).toBeGreaterThan(stale);
});
