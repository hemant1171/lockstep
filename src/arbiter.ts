import { DurableObject } from "cloudflare:workers";
import type {
  AcquireRequest,
  AcquireResult,
  Fence,
  HeartbeatRequest,
  HeartbeatResult,
  Lane,
  LedgerEntry,
  LedgerKind,
  ReleaseRequest,
  ResourceStatus,
  Waiter,
} from "./protocol";

/**
 * ResourceArbiter — one instance per scarce resource.
 *
 * The whole correctness argument rests on one property of the runtime: a
 * Durable Object instance handles one request at a time, and there is exactly
 * one instance per name, globally. So `getByName("browser:antara")` is a
 * serialization point. Every acquire, heartbeat, release and expiry for that
 * resource is ordered with respect to every other one, without a lock, a lease
 * table in Redis, or a consensus round.
 *
 * That is why this is a Durable Object and not a Worker with a KV store: KV is
 * eventually consistent and has no ordering, so two agents reading "free" at
 * the same moment would both write "mine" and both believe it.
 */

const DEFAULT_TTL_MS = 30_000;
const YIELD_GRACE_MS = 10_000;
const LEDGER_KEEP = 200;

interface HolderRow extends Record<string, SqlStorageValue> {
  lease_id: string;
  agent: string;
  lane: Lane;
  fence: number;
  intent: string;
  acquired_at: number;
  expires_at: number;
  ttl_ms: number;
  yield_requested: number;
  yield_reason: string | null;
  yield_deadline: number | null;
}

interface QueueRow extends Record<string, SqlStorageValue> {
  seq: number;
  ticket: string;
  agent: string;
  lane: Lane;
  enqueued_at: number;
  intent: string;
  ttl_ms: number;
}

interface LedgerRow extends Record<string, SqlStorageValue> {
  seq: number;
  at: number;
  kind: string;
  agent: string;
  fence: number | null;
  detail: string;
}

export class ResourceArbiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Schema setup only. Nothing that touches the network or another DO goes
    // in here: blockConcurrencyWhile stalls every request to this instance.
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS holder (
          one            INTEGER PRIMARY KEY CHECK (one = 1),
          lease_id       TEXT NOT NULL,
          agent          TEXT NOT NULL,
          lane           TEXT NOT NULL,
          fence          INTEGER NOT NULL,
          intent         TEXT NOT NULL DEFAULT '',
          acquired_at    INTEGER NOT NULL,
          expires_at     INTEGER NOT NULL,
          ttl_ms         INTEGER NOT NULL,
          yield_requested INTEGER NOT NULL DEFAULT 0,
          yield_reason   TEXT,
          yield_deadline INTEGER
        );
        CREATE TABLE IF NOT EXISTS queue (
          seq         INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket      TEXT NOT NULL UNIQUE,
          agent       TEXT NOT NULL,
          lane        TEXT NOT NULL,
          enqueued_at INTEGER NOT NULL,
          intent      TEXT NOT NULL DEFAULT '',
          ttl_ms      INTEGER NOT NULL DEFAULT 30000
        );
        CREATE TABLE IF NOT EXISTS ledger (
          seq    INTEGER PRIMARY KEY AUTOINCREMENT,
          at     INTEGER NOT NULL,
          kind   TEXT NOT NULL,
          agent  TEXT NOT NULL,
          fence  INTEGER,
          detail TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    });
  }

  // ---------------------------------------------------------------- helpers

  private get name(): string {
    return this.ctx.id.name ?? this.ctx.id.toString();
  }

  private holder(): HolderRow | null {
    return (
      this.ctx.storage.sql
        .exec<HolderRow>("SELECT * FROM holder WHERE one = 1")
        .toArray()[0] ?? null
    );
  }

  /**
   * The fence counter. Monotonic, never reused, survives eviction because it
   * lives in SQLite rather than in a field on this object.
   */
  private nextFence(): Fence {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'fence'")
      .toArray()[0];
    const next = (row ? Number(row.value) : 0) + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('fence', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(next),
    );
    return next;
  }

  private currentFence(): Fence {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'fence'")
      .toArray()[0];
    return row ? Number(row.value) : 0;
  }

  private log(kind: LedgerKind, agent: string, fence: Fence | null, detail = ""): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO ledger (at, kind, agent, fence, detail) VALUES (?, ?, ?, ?, ?)",
      Date.now(),
      kind,
      agent,
      fence,
      detail,
    );
    // Keep the ledger bounded. The window is generous enough that a demo and a
    // post-mortem both fit; a production deployment would ship entries out to
    // an analytics sink before trimming.
    this.ctx.storage.sql.exec(
      "DELETE FROM ledger WHERE seq <= (SELECT MAX(seq) FROM ledger) - ?",
      LEDGER_KEEP,
    );
  }

  /** Waiters in service order: VIPs first, then FIFO by arrival within a lane. */
  private queueRows(): QueueRow[] {
    return this.ctx.storage.sql
      .exec<QueueRow>(
        "SELECT * FROM queue ORDER BY (lane = 'vip') DESC, seq ASC",
      )
      .toArray();
  }

  /**
   * One alarm per DO, so it is always set to whichever deadline comes first:
   * the lease's own expiry, or the grace period on a yield request.
   */
  private async rearm(): Promise<void> {
    const h = this.holder();
    if (!h) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const deadlines = [h.expires_at];
    if (h.yield_requested && h.yield_deadline) deadlines.push(h.yield_deadline);
    await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  // -------------------------------------------------------------------- RPC

  async acquire(req: AcquireRequest): Promise<AcquireResult> {
    const now = Date.now();
    const lane: Lane = req.lane ?? "bot";
    const ttl = req.ttlMs ?? DEFAULT_TTL_MS;
    const intent = req.intent ?? "";

    // A lease whose deadline has already passed is not a lease. Reap it before
    // deciding anything, so a crashed holder cannot block a grant just because
    // the alarm has not fired yet.
    this.reapIfOverdue(now);

    const held = this.holder();

    if (!held) {
      if (req.ticket) {
        this.ctx.storage.sql.exec("DELETE FROM queue WHERE ticket = ?", req.ticket);
      }
      const granted = this.grant(req.agent, lane, ttl, intent, now);
      await this.rearm();
      this.broadcast();
      return granted;
    }

    // Already the holder — hand back the live lease instead of deadlocking the
    // caller behind itself.
    if (held.agent === req.agent) {
      return {
        granted: true,
        leaseId: held.lease_id,
        fence: held.fence,
        expiresAt: held.expires_at,
        yieldGraceMs: YIELD_GRACE_MS,
      };
    }

    // One agent, one place in the queue. An agent that asks again — because it
    // lost its ticket, restarted, or has a retry loop — keeps the place it
    // already earned rather than taking a second slot and starving its peers.
    const sameAgent = this.ctx.storage.sql
      .exec<QueueRow>("SELECT * FROM queue WHERE agent = ?", req.agent)
      .toArray()[0];

    const ticket = sameAgent?.ticket ?? req.ticket ?? crypto.randomUUID();
    const existing =
      sameAgent ??
      this.ctx.storage.sql
        .exec<QueueRow>("SELECT * FROM queue WHERE ticket = ?", ticket)
        .toArray()[0];

    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO queue (ticket, agent, lane, enqueued_at, intent, ttl_ms) VALUES (?, ?, ?, ?, ?, ?)",
        ticket,
        req.agent,
        lane,
        now,
        intent,
        ttl,
      );
      this.log("queued", req.agent, null, `lane=${lane} behind=${held.agent}`);
    }

    // A human arriving behind a bot is the case this whole system exists for.
    // Ask the holder to yield at its next unit boundary; the alarm enforces it
    // if the holder does not comply.
    if (lane === "vip" && held.lane !== "vip" && !held.yield_requested) {
      this.requestYield("vip", now);
      await this.rearm();
    }

    const order = this.queueRows();
    const position = order.findIndex((w) => w.ticket === ticket);
    this.broadcast();

    return {
      granted: false,
      position: position < 0 ? order.length : position,
      heldBy: held.agent,
      holderExpiresAt: held.expires_at,
      ticket,
    };
  }

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatResult> {
    const now = Date.now();
    const h = this.holder();

    // Stale fence: this caller believes it holds a lease that has since been
    // expired and re-granted. Telling it ok:false is what stops the zombie
    // write.
    if (!h || h.lease_id !== req.leaseId || h.fence !== req.fence) {
      this.log(
        "fence-rejected",
        req.leaseId,
        req.fence,
        `heartbeat with fence ${req.fence}, current ${this.currentFence()}`,
      );
      this.broadcast();
      return { ok: false, shouldYield: true, deadline: now, expiresAt: now };
    }

    const expiresAt = now + h.ttl_ms;
    this.ctx.storage.sql.exec(
      "UPDATE holder SET expires_at = ?, intent = COALESCE(?, intent) WHERE one = 1",
      expiresAt,
      req.intent ?? null,
    );
    await this.rearm();
    this.broadcast();

    return {
      ok: true,
      shouldYield: h.yield_requested === 1,
      yieldReason: (h.yield_reason as HeartbeatResult["yieldReason"]) ?? undefined,
      deadline: h.yield_deadline ?? expiresAt,
      expiresAt,
    };
  }

  async release(req: ReleaseRequest): Promise<{ ok: boolean; promoted: string | null }> {
    const h = this.holder();
    if (!h || h.lease_id !== req.leaseId || h.fence !== req.fence) {
      this.log("fence-rejected", req.leaseId, req.fence, "release with stale fence");
      this.broadcast();
      return { ok: false, promoted: null };
    }

    const outcome = req.outcome ?? "done";
    this.log(
      outcome === "yielded" ? "yielded" : "released",
      h.agent,
      h.fence,
      req.note ?? outcome,
    );
    this.ctx.storage.sql.exec("DELETE FROM holder WHERE one = 1");

    const promoted = this.promote(Date.now());
    await this.rearm();
    this.broadcast();
    return { ok: true, promoted };
  }

  async status(): Promise<ResourceStatus> {
    this.reapIfOverdue(Date.now());
    return this.snapshot();
  }

  /** Read-only view of current state. Never mutates, so it is safe to call
   *  from the broadcast path without re-entering the reaper. */
  private snapshot(): ResourceStatus {
    const h = this.holder();
    const ledger = this.ctx.storage.sql
      .exec<LedgerRow>(
        "SELECT seq, at, kind, agent, fence, detail FROM ledger ORDER BY seq DESC LIMIT 60",
      )
      .toArray() as unknown as LedgerEntry[];

    return {
      resource: this.name,
      holder: h
        ? {
            agent: h.agent,
            leaseId: h.lease_id,
            fence: h.fence,
            lane: h.lane,
            intent: h.intent,
            acquiredAt: h.acquired_at,
            expiresAt: h.expires_at,
            yieldRequested: h.yield_requested === 1,
            yieldDeadline: h.yield_deadline,
          }
        : null,
      queue: this.queueRows().map<Waiter>((w) => ({
        ticket: w.ticket,
        agent: w.agent,
        lane: w.lane,
        enqueuedAt: w.enqueued_at,
        intent: w.intent,
      })),
      fence: this.currentFence(),
      ledger,
    };
  }

  /**
   * Validity check for a downstream resource: "is fence N still the current
   * holder's?". A proxy in front of the real resource calls this and refuses
   * the write when it is not.
   */
  async validate(
    fence: Fence,
  ): Promise<{ valid: boolean; current: Fence; reason?: "superseded" | "no-holder" }> {
    this.reapIfOverdue(Date.now());
    const h = this.holder();
    const current = this.currentFence();
    const valid = !!h && h.fence === fence;
    if (valid) return { valid, current };
    // Two different refusals that a caller has to tell apart: somebody else
    // holds the resource now, or nobody does and this token is simply dead.
    // Reporting both as "superseded" made the dashboard claim a write had been
    // overtaken by the very fence it was carrying.
    const reason = h ? "superseded" : "no-holder";
    this.log("fence-rejected", h?.agent ?? "unknown", fence, `validate · ${reason}`);
    return { valid, current, reason };
  }

  /** Ask the current holder to stand down at its next boundary. */
  async drain(reason: "drain" | "fair-share" = "drain"): Promise<{ ok: boolean }> {
    const h = this.holder();
    if (!h || h.yield_requested) return { ok: false };
    this.requestYield(reason, Date.now());
    await this.rearm();
    this.broadcast();
    return { ok: true };
  }

  // ------------------------------------------------------------ state moves

  private grant(
    agent: string,
    lane: Lane,
    ttlMs: number,
    intent: string,
    now: number,
  ): AcquireResult & { granted: true } {
    const fence = this.nextFence();
    const leaseId = crypto.randomUUID();
    const expiresAt = now + ttlMs;

    // Persist before anything else observes the grant. If this instance is
    // evicted on the next line, the lease is still on disk and the alarm still
    // reaps it.
    this.ctx.storage.sql.exec(
      `INSERT INTO holder (one, lease_id, agent, lane, fence, intent, acquired_at, expires_at, ttl_ms, yield_requested)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      leaseId,
      agent,
      lane,
      fence,
      intent,
      now,
      expiresAt,
      ttlMs,
    );
    this.log("granted", agent, fence, `lane=${lane} ttl=${ttlMs}ms`);

    return { granted: true, leaseId, fence, expiresAt, yieldGraceMs: YIELD_GRACE_MS };
  }

  private requestYield(reason: "vip" | "fair-share" | "drain", now: number): void {
    const deadline = now + YIELD_GRACE_MS;
    this.ctx.storage.sql.exec(
      "UPDATE holder SET yield_requested = 1, yield_reason = ?, yield_deadline = ? WHERE one = 1",
      reason,
      deadline,
    );
    const h = this.holder();
    if (h) {
      this.log("yield-requested", h.agent, h.fence, `reason=${reason} grace=${YIELD_GRACE_MS}ms`);
    }
  }

  /** Give the resource to the next waiter in service order. */
  private promote(now: number): string | null {
    const next = this.queueRows()[0];
    if (!next) return null;
    this.ctx.storage.sql.exec("DELETE FROM queue WHERE ticket = ?", next.ticket);
    const waited = now - next.enqueued_at;
    this.grant(next.agent, next.lane, next.ttl_ms, next.intent, now);
    this.log("promoted", next.agent, this.currentFence(), `waited=${waited}ms`);
    return next.agent;
  }

  /**
   * Crash recovery and yield enforcement, in one place so that every entry
   * point sees the same truth rather than trusting the alarm to have run.
   */
  private reapIfOverdue(now: number): boolean {
    const h = this.holder();
    if (!h) return false;

    const expired = h.expires_at <= now;
    const yieldBlown = h.yield_requested === 1 && h.yield_deadline !== null && h.yield_deadline <= now;
    if (!expired && !yieldBlown) return false;

    this.ctx.storage.sql.exec("DELETE FROM holder WHERE one = 1");
    this.log(
      "expired",
      h.agent,
      h.fence,
      expired
        ? `ttl elapsed ${now - h.expires_at}ms ago — holder presumed dead`
        : `ignored yield request for ${now - (h.yield_deadline ?? now)}ms — force-expired`,
    );
    this.promote(now);
    return true;
  }

  async alarm(): Promise<void> {
    const changed = this.reapIfOverdue(Date.now());
    await this.rearm();
    if (changed) this.broadcast();
  }

  // ------------------------------------------------------------- dashboard

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    // Hibernation: the socket survives the instance being evicted, so an idle
    // dashboard costs nothing while still getting the next event.
    this.ctx.acceptWebSocket(pair[1]);
    const snapshot = await this.status();
    pair[1].send(JSON.stringify({ type: "status", status: snapshot }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    if (message === "ping") ws.send("pong");
  }

  private broadcast(): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    // Built once, synchronously, from the state as it stands at the end of the
    // operation that called us.
    const frame = JSON.stringify({ type: "status", status: this.snapshot() });
    for (const ws of sockets) {
      try {
        ws.send(frame);
      } catch {
        // A socket that has gone away is not an error worth propagating; the
        // close handler cleans it up.
      }
    }
  }
}
