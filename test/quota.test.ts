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

  it("keeps an auditable history of who saw what", async () => {
    const gate = env.QUOTA.getByName(provider("history"));
    await gate.report("redditAgent", "throttled", "429 from provider");
    await gate.report("twitterAgent", "exhausted", "usage limit reached");

    const log = await gate.history();
    expect(log.map((e) => e.signal)).toContain("exhausted");
    expect(log.map((e) => e.agent)).toContain("redditAgent");
  });
});
