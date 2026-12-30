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
 */

const THROTTLE_BACKOFF_MS = 180_000; // 3 minutes
const EXHAUSTED_BACKOFF_MS = 3_600_000; // 1 hour

type Verdict = "ok" | "throttled" | "exhausted";

interface GateRow extends Record<string, SqlStorageValue> {
  one: number;
  state: Verdict;
  until: number;
  since: number;
  alerted: number;
  observations: number;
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
          observations INTEGER NOT NULL DEFAULT 0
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
      "UPDATE gate SET state = 'ok', until = 0, since = 0, alerted = 0 WHERE one = 1",
    );
    return { ok: true };
  }
}
