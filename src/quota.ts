import { DurableObject } from "cloudflare:workers";
import type { QuotaState } from "./protocol";

/**
 * QuotaGate — one instance per shared provider, e.g. "anthropic" or "openai".
 *
 * A lease stops two agents using a resource at the same moment. It does nothing
 * about the other shared-resource failure: a fleet that has collectively run
 * out of credit. Each agent retries independently, every retry costs a request,
 * and the provider sees a thundering herd from one customer.
 *
 * The gate exists because the two ways a provider says no mean opposite things:
 *
 *   throttled   you are going too fast this second. Wait seconds. Nobody needs
 *               to know; this is normal operation under load.
 *   exhausted   the credit for this window is gone. Waiting seconds is useless
 *               and every retry is waste. The fleet stands down for the window
 *               and a human is told once.
 *
 * Treating the second as the first is the expensive mistake: a fleet of ten
 * agents retrying a hard limit every 30 seconds burns an hour of requests to
 * learn what one request already said.
 *
 * Both of those are reactions, though — they clean up after a limit is hit. The
 * token bucket below is the proactive half: the fleet draws permission from one
 * shared allowance, so it paces itself instead of sprinting into the wall and
 * then backing off neatly.
 */

const THROTTLE_BACKOFF_MS = 180_000; // 3 minutes
const EXHAUSTED_BACKOFF_MS = 3_600_000; // 1 hour
const DEFAULT_RATE_PER_MIN = 60;
const DEFAULT_BURST = 10;

type Verdict = "ok" | "throttled" | "exhausted";

interface GateRow extends Record<string, SqlStorageValue> {
  one: number;
  state: Verdict;
  until: number;
  since: number;
  alerted: number;
  observations: number;
  rate_per_min: number;
  burst: number;
  tokens: number;
  refilled_at: number;
}

interface GateLogRow extends Record<string, SqlStorageValue> {
  seq: number;
  at: number;
  agent: string;
  signal: string;
  detail: string;
}

export class QuotaGate extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS gate (
          one          INTEGER PRIMARY KEY CHECK (one = 1),
          state        TEXT NOT NULL DEFAULT 'ok',
          until        INTEGER NOT NULL DEFAULT 0,
          since        INTEGER NOT NULL DEFAULT 0,
          alerted      INTEGER NOT NULL DEFAULT 0,
          observations INTEGER NOT NULL DEFAULT 0,
          rate_per_min REAL    NOT NULL DEFAULT 60,
          burst        REAL    NOT NULL DEFAULT 10,
          tokens       REAL    NOT NULL DEFAULT 10,
          refilled_at  INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO gate (one) VALUES (1);
        CREATE TABLE IF NOT EXISTS gate_log (
          seq    INTEGER PRIMARY KEY AUTOINCREMENT,
          at     INTEGER NOT NULL,
          agent  TEXT NOT NULL,
          signal TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT ''
        );
      `);
    });
  }

  private row(): GateRow {
    return this.ctx.storage.sql
      .exec<GateRow>("SELECT * FROM gate WHERE one = 1")
      .one();
  }

  /**
   * Called by an agent before it spends a request. Cheap: no network, no
   * provider probe. During a back-off this returns immediately, which is the
   * entire saving — the agent never opens a browser or builds a prompt.
   */
  async check(): Promise<QuotaState> {
    const now = Date.now();
    const g = this.row();

    if (g.state === "ok") return { state: "ok" };

    if (g.until <= now) {
      // The window has passed. Clear back to ok and let the next caller find
      // out for real; the alternative is probing here and making every agent
      // that happens to ask pay for the discovery.
      this.ctx.storage.sql.exec(
        "UPDATE gate SET state = 'ok', until = 0, since = 0, alerted = 0 WHERE one = 1",
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO gate_log (at, agent, signal, detail) VALUES (?, 'gate', 'reopened', ?)",
        now,
        `after ${g.state}`,
      );
      return { state: "ok" };
    }

    return g.state === "exhausted"
      ? { state: "exhausted", retryAfter: g.until, since: g.since }
      : { state: "throttled", retryAfter: g.until };
  }

  /**
   * Refill the bucket to `now`. Continuous, not a tick: tokens accrue by
   * elapsed time, so there is no timer to run and nothing to catch up after an
   * eviction. Stored as a float because a rate of 60/min is one per second and
   * rounding would quietly lose throughput.
   */
  private refill(now: number): GateRow {
    const g = this.row();
    const elapsed = Math.max(0, now - (g.refilled_at || now));
    if (elapsed === 0 && g.refilled_at) return g;
    const gained = (elapsed / 60_000) * g.rate_per_min;
    const tokens = Math.min(g.burst, g.tokens + gained);
    this.ctx.storage.sql.exec(
      "UPDATE gate SET tokens = ?, refilled_at = ? WHERE one = 1",
      tokens,
      now,
    );
    return this.row();
  }

  /**
   * Ask permission to spend `cost` requests, before spending them.
   *
   * This is the proactive half of the gate. `check()` tells you whether the
   * provider has already said no; this decides whether the fleet is allowed to
   * ask at all yet. A bot calls it, and on a refusal waits `retryAfter` rather
   * than firing the request and discovering the limit the expensive way.
   *
   * A closed gate outranks the bucket — there is no point pacing politely into
   * a window that is already spent.
   */
  async take(
    agent: string,
    cost = 1,
  ): Promise<{
    ok: boolean;
    retryAfter: number;
    tokens: number;
    state: Verdict;
    reason?: "backoff" | "rate";
  }> {
    const now = Date.now();
    const state = await this.check();

    if (state.state !== "ok") {
      const g = this.row();
      return {
        ok: false,
        retryAfter: state.retryAfter,
        tokens: g.tokens,
        state: state.state,
        reason: "backoff",
      };
    }

    const g = this.refill(now);
    if (g.tokens >= cost) {
      this.ctx.storage.sql.exec("UPDATE gate SET tokens = tokens - ? WHERE one = 1", cost);
      return { ok: true, retryAfter: 0, tokens: g.tokens - cost, state: "ok" };
    }

    // Not enough yet. Tell the caller exactly when it will be, so a fleet
    // spreads out instead of every bot retrying on the same 1s timer.
    const shortfall = cost - g.tokens;
    const waitMs = Math.ceil((shortfall / g.rate_per_min) * 60_000);
    this.ctx.storage.sql.exec(
      "INSERT INTO gate_log (at, agent, signal, detail) VALUES (?, ?, 'rate-limited', ?)",
      now,
      agent,
      `wanted ${cost}, had ${g.tokens.toFixed(2)}, wait ${waitMs}ms`,
    );
    return { ok: false, retryAfter: now + waitMs, tokens: g.tokens, state: "ok", reason: "rate" };
  }

  /** Set the pace for this provider. Burst defaults to one second of rate. */
  async configure(ratePerMin: number, burst?: number): Promise<{ ratePerMin: number; burst: number }> {
    const b = burst ?? Math.max(1, Math.ceil(ratePerMin / 6));
    this.ctx.storage.sql.exec(
      "UPDATE gate SET rate_per_min = ?, burst = ?, tokens = MIN(tokens, ?), refilled_at = ? WHERE one = 1",
      ratePerMin,
      b,
      b,
      Date.now(),
    );
    return { ratePerMin, burst: b };
  }

  /** Current pace and how much allowance is banked right now. */
  async budget(): Promise<{ tokens: number; burst: number; ratePerMin: number; state: Verdict }> {
    const g = this.refill(Date.now());
    return { tokens: g.tokens, burst: g.burst, ratePerMin: g.rate_per_min, state: g.state };
  }

  /**
   * An agent reports what the provider actually said. One agent discovering a
   * hard limit is enough to stand the whole fleet down — that is the point of
   * the gate being shared state rather than per-process back-off.
   */
  async report(
    agent: string,
    signal: Verdict,
    detail = "",
  ): Promise<{ state: Verdict; alert: boolean; until: number }> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO gate_log (at, agent, signal, detail) VALUES (?, ?, ?, ?)",
      now,
      agent,
      signal,
      detail,
    );
    this.ctx.storage.sql.exec(
      "UPDATE gate SET observations = observations + 1 WHERE one = 1",
    );

    if (signal === "ok") {
      const g = this.row();
      // A success while throttled means the squeeze has passed. A success
      // while exhausted is not trusted: the window is the window.
      if (g.state === "throttled") {
        this.ctx.storage.sql.exec(
          "UPDATE gate SET state = 'ok', until = 0 WHERE one = 1",
        );
      }
      return { state: "ok", alert: false, until: 0 };
    }

    // A 429 is the provider saying our pace is too high. Halving the rate makes
    // the gate adapt instead of returning to exactly the speed that just failed.
    if (signal === "throttled") {
      const g = this.row();
      const slower = Math.max(6, g.rate_per_min / 2);
      this.ctx.storage.sql.exec(
        "UPDATE gate SET rate_per_min = ?, tokens = 0, refilled_at = ? WHERE one = 1",
        slower,
        now,
      );
    }

    const backoff = signal === "exhausted" ? EXHAUSTED_BACKOFF_MS : THROTTLE_BACKOFF_MS;
    const prior = this.row();
    const until = now + backoff;

    // Exhaustion outranks throttling: a throttle report must not shorten a
    // standing exhaustion back-off.
    if (prior.state === "exhausted" && signal === "throttled") {
      return { state: "exhausted", alert: false, until: prior.until };
    }

    const alert = signal === "exhausted" && prior.alerted === 0;
    this.ctx.storage.sql.exec(
      "UPDATE gate SET state = ?, until = ?, since = ?, alerted = ? WHERE one = 1",
      signal,
      until,
      prior.state === signal && prior.since ? prior.since : now,
      signal === "exhausted" ? 1 : prior.alerted,
    );

    return { state: signal, alert, until };
  }

  async history(limit = 40): Promise<
    Array<{ seq: number; at: number; agent: string; signal: string; detail: string }>
  > {
    return this.ctx.storage.sql
      .exec<GateLogRow>(
        "SELECT seq, at, agent, signal, detail FROM gate_log ORDER BY seq DESC LIMIT ?",
        limit,
      )
      .toArray();
  }

  /** Test and ops hook: clear the gate without waiting out the window. */
  async reset(): Promise<{ ok: true }> {
    this.ctx.storage.sql.exec(
      // The pace is restored too: a 429 halves it, and a reset that left the
      // halved rate in place would look like the gate had simply got slower.
      "UPDATE gate SET state = 'ok', until = 0, since = 0, alerted = 0, rate_per_min = ?, tokens = burst, refilled_at = ? WHERE one = 1",
      DEFAULT_RATE_PER_MIN,
      Date.now(),
    );
    return { ok: true };
  }
}
