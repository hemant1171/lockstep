/**
 * Lockstep wire protocol.
 *
 * One file, shared by the arbiter, the Worker router and the agent client, so
 * there is exactly one definition of every message that crosses a boundary.
 */

/** Why an agent wants the resource. Decides queue priority, nothing else. */
export type Lane = "bot" | "vip";

/**
 * A fencing token. Monotonic per resource, handed out with every grant.
 *
 * The holder presents it with each protected write. A token lower than the
 * resource's current one means the holder was preempted or expired and has not
 * noticed yet, so the write is rejected. This is what makes lease expiry safe:
 * without it, a lease that expires mid-flight lets a zombie holder and the new
 * holder write at the same time.
 */
export type Fence = number;

export interface AcquireRequest {
  /** Stable agent identity, e.g. "redditAgent". Used for fairness and the ledger. */
  agent: string;
  lane?: Lane;
  /** How long the lease is good for without a heartbeat. Default 30s. */
  ttlMs?: number;
  /** Free-form note shown on the dashboard, e.g. "posting comment 3/7". */
  intent?: string;
  /**
   * Returned by a previous Queued response. Passing it back makes acquire
   * idempotent: a waiter polling for its turn keeps its place instead of
   * going to the back of the queue on every call.
   */
  ticket?: string;
}

export interface Granted {
  granted: true;
  leaseId: string;
  fence: Fence;
  expiresAt: number;
  /** How long a yield request gives the holder before force-expiry. */
  yieldGraceMs: number;
}

export interface Queued {
  granted: false;
  /** 0-based position in the queue. 0 means next in line. */
  position: number;
  /** Who holds it now, for the dashboard and for logs. */
  heldBy: string | null;
  /** Server's estimate of when the current lease falls due. */
  holderExpiresAt: number | null;
  ticket: string;
}

export type AcquireResult = Granted | Queued;

export interface HeartbeatRequest {
  leaseId: string;
  fence: Fence;
  /** Optional progress note; replaces the intent shown on the dashboard. */
  intent?: string;
}

export interface HeartbeatResult {
  ok: boolean;
  /**
   * The whole point of cooperative preemption. True means: finish the unit of
   * work you are on, then release. You are not being cut off mid-write.
   */
  shouldYield: boolean;
  yieldReason?: "vip" | "fair-share" | "drain";
  /** When the lease is force-expired if it has not been released by then. */
  deadline: number;
  expiresAt: number;
}

export type ReleaseOutcome = "done" | "yielded" | "failed";

export interface ReleaseRequest {
  leaseId: string;
  fence: Fence;
  outcome?: ReleaseOutcome;
  note?: string;
}

/** Every state change is one of these, appended and never mutated. */
export type LedgerKind =
  | "granted"
  | "queued"
  | "released"
  | "yield-requested"
  | "yielded"
  | "expired"
  | "fence-rejected"
  | "denied-quota"
  | "promoted";

export interface LedgerEntry {
  seq: number;
  at: number;
  kind: LedgerKind;
  agent: string;
  fence: Fence | null;
  detail: string;
}

export interface Waiter {
  ticket: string;
  agent: string;
  lane: Lane;
  enqueuedAt: number;
  intent: string;
}

export interface ResourceStatus {
  resource: string;
  holder: {
    agent: string;
    leaseId: string;
    fence: Fence;
    lane: Lane;
    intent: string;
    acquiredAt: number;
    expiresAt: number;
    yieldRequested: boolean;
    yieldDeadline: number | null;
  } | null;
  queue: Waiter[];
  fence: Fence;
  ledger: LedgerEntry[];
}

/** Quota gate verdicts. Mirrors the two failure modes a real provider has. */
export type QuotaState =
  | { state: "ok" }
  /** Throttled right now; back off briefly and retry. Nobody is told. */
  | { state: "throttled"; retryAfter: number }
  /** Out of credit for the window. The whole fleet stands down and a human is told. */
  | { state: "exhausted"; retryAfter: number; since: number };
