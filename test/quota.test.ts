import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * The gate's whole value is in telling two failures apart. These tests pin that
 * distinction down, because collapsing it is the expensive bug: a fleet that
 * treats hard exhaustion as a throttle retries all window long for nothing.
 */

let n = 0;
const provider = (label: string) => `${label}-${++n}-${crypto.randomUUID().slice(0, 8)}`;

describe("quota gate", () => {
  it("starts open", async () => {
    const gate = env.QUOTA.getByName(provider("fresh"));
    expect(await gate.check()).toEqual({ state: "ok" });
  });

  it("closes briefly and silently on a throttle", async () => {
    const gate = env.QUOTA.getByName(provider("throttle"));
    const result = await gate.report("redditAgent", "throttled", "429");

    expect(result.state).toBe("throttled");
    // A throttle is routine. Nobody is woken up for it.
    expect(result.alert).toBe(false);

    const state = await gate.check();
    expect(state.state).toBe("throttled");
    // Minutes, not an hour.
    if (state.state === "throttled") {
      expect(state.retryAfter - Date.now()).toBeLessThan(10 * 60_000);
    }
  });

  it("stands the fleet down for the window on exhaustion, and alerts once", async () => {
    const gate = env.QUOTA.getByName(provider("exhausted"));
    const first = await gate.report("twitterAgent", "exhausted", "usage limit reached");

    expect(first.state).toBe("exhausted");
    expect(first.alert).toBe(true);

    // The second agent to discover it must not raise a second alarm.
    const second = await gate.report("redditAgent", "exhausted", "usage limit reached");
    expect(second.alert).toBe(false);

    const state = await gate.check();
    expect(state.state).toBe("exhausted");
    if (state.state === "exhausted") {
      expect(state.retryAfter - Date.now()).toBeGreaterThan(30 * 60_000);
    }
  });

  it("does not let a throttle report shorten a standing exhaustion", async () => {
    const gate = env.QUOTA.getByName(provider("precedence"));
    const hard = await gate.report("twitterAgent", "exhausted");
    const soft = await gate.report("redditAgent", "throttled");

    // Otherwise one agent's 429 would reopen the gate an hour early and the
    // fleet would pile back into a limit that has not moved.
    expect(soft.state).toBe("exhausted");
    expect(soft.until).toBe(hard.until);
    expect((await gate.check()).state).toBe("exhausted");
  });

  it("reopens on success after a throttle but not after exhaustion", async () => {
    const throttled = env.QUOTA.getByName(provider("recover-soft"));
    await throttled.report("agent", "throttled");
    await throttled.report("agent", "ok");
    expect((await throttled.check()).state).toBe("ok");

    const dead = env.QUOTA.getByName(provider("recover-hard"));
    await dead.report("agent", "exhausted");
    await dead.report("agent", "ok");
    // A stray success does not buy back a spent window.
    expect((await dead.check()).state).toBe("exhausted");
  });

  it("paces the fleet with a shared token bucket", async () => {
    const gate = env.QUOTA.getByName(provider("bucket"));
    await gate.configure(60, 3); // 1/sec, 3 banked

    // The burst is spendable immediately...
    for (let i = 0; i < 3; i++) {
      const r = await gate.take("redditAgent");
      expect(r.ok).toBe(true);
    }
    // ...and then the fleet has to wait, rather than firing anyway.
    const denied = await gate.take("twitterAgent");
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe("rate");
    expect(denied.state).toBe("ok"); // the provider has not said no — we have
    expect(denied.retryAfter).toBeGreaterThan(Date.now());
  });

  it("shares one allowance across every agent, not one each", async () => {
    const gate = env.QUOTA.getByName(provider("shared"));
    await gate.configure(60, 2);

    expect((await gate.take("redditAgent")).ok).toBe(true);
    expect((await gate.take("twitterAgent")).ok).toBe(true);
    // A third agent finds the budget already spent by its siblings. That is the
    // whole point: per-process limiters would each allow their own burst.
    expect((await gate.take("linkedinAgent")).ok).toBe(false);
  });

  it("refills over time", async () => {
    const gate = env.QUOTA.getByName(provider("refill"));
    await gate.configure(6000, 1); // 100/sec so the test does not sleep long
    expect((await gate.take("agent")).ok).toBe(true);
    expect((await gate.take("agent")).ok).toBe(false);

    await new Promise((r) => setTimeout(r, 60));
    expect((await gate.take("agent")).ok).toBe(true);
  });

  it("refuses on a closed gate before it even considers the pace", async () => {
    const gate = env.QUOTA.getByName(provider("closed"));
    await gate.configure(6000, 50); // plenty of tokens
    await gate.report("twitterAgent", "exhausted");

    const r = await gate.take("redditAgent");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("backoff"); // not "rate" — the window is spent
    expect(r.state).toBe("exhausted");
  });

  it("slows its own pace when the provider throttles it", async () => {
    const gate = env.QUOTA.getByName(provider("adapt"));
    await gate.configure(120, 5);
    const before = (await gate.budget()).ratePerMin;

    await gate.report("redditAgent", "throttled", "429");
    const after = (await gate.budget()).ratePerMin;

    // Returning to exactly the rate that just earned a 429 would be daft.
    expect(after).toBeLessThan(before);
    expect(after).toBe(60);
  });

  it("keeps an auditable history of who saw what", async () => {
    const gate = env.QUOTA.getByName(provider("history"));
    await gate.report("redditAgent", "throttled", "429 from provider");
    await gate.report("twitterAgent", "exhausted", "usage limit reached");

    const log = await gate.history();
    expect(log.map((e) => e.signal)).toContain("exhausted");
    expect(log.map((e) => e.agent)).toContain("redditAgent");
  });
});

it("a reset restores the pace, not just the allowance", async () => {
  const gate = env.QUOTA.getByName(`reset-pace-${crypto.randomUUID()}`);
  // 24 on purpose: halved it is 12, which is nothing like the 60 default, so a
  // reset that quietly left the halved rate in place would fail this.
  await gate.configure(24, 4);
  await gate.report("redditAgent", "throttled", "429");
  expect((await gate.budget()).ratePerMin).toBe(12); // halved by the 429

  await gate.reset();
  const after = await gate.budget();
  expect(after.ratePerMin).toBe(60); // back to the default, not 12
  expect(after.state).toBe("ok");
  expect(after.tokens).toBe(after.burst);
});
