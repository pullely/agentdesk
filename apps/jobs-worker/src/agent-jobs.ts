import { DurableObject } from "cloudflare:workers";
import type { JobFireOutcome, JobFireReason, JobSpec } from "@saas/contracts/jobs";
import {
  appendEvent,
  debounceSeconds,
  eventFact,
  eventSlot,
  matchingTriggers,
  maxAttempts,
  planNext,
  retryDelayMs,
  slotsBetween,
  type EventFact,
  type Fetcher,
  type FireSummary,
  type AgentRunReport,
  type JobEventCall,
  type JobState,
  type JobsLimits,
  type JobsRequest,
  type JobsTenant,
  type SyncedJob,
} from "@saas/agent-core/jobs";
import { compileWhere } from "@saas/agent-core/datastore";
import { createJobsRepository, JOB_FIRES_METRIC, JOB_HTTP_SECONDS_METRIC, type JobsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { createMeteringRepository } from "@saas/db/metering";
import { runAction, type ActionResult, type FireContext } from "./actions.js";
import { emitAutoPause, emitFireEvent, FAILED_OUTCOMES, NOTICE_EVERY_MS, noticeText, postNotice, type FinishedFire } from "./notices.js";
import type { Env } from "./env.js";

// THE AGENT JOBS — one Durable Object (SQLite) per agent, named
// org_id:project_id (agentdesk-agent-jobs design §4). It owns timing: each
// job's next time, the slots already fired, debounce windows and in-flight
// leases. D1 owns the definition and the history; the DO trusts its caller.
//
//   jobs     job_id → spec, spec_version, enabled, tz, next_at, cursor_at, …
//   slots    (job_id, slot) → fire_id         one fire per slot, 35 days
//   pending  (job_id) → an open debounce window: its events    (JB-9)
//   inflight fire_id → job_id, lease_until    overlap and interrupted runs
//   waiting  job_id → a fire queued behind a running one (overlap: queue)
//   retries  fire_id → the next attempt of a fire and when (retry, JB-5)
//   nonces   signature → when: inbound webhooks seen in the last 10 min (JB-10)
//   chains   (marker, job_id) → depth: run:<id> of this job's own runs (JB-9)
//   runs     fire_id → an agent run in flight: its fire, its run id (JB-11)
//   threads  (job_id, month) → the job's Slack thread this UTC month (JB-11)
//   meta     k → v      tenant, limits, unflushed fire count, copy-back marks
//   notices  job_id → when its last failure notice was posted   (JB-8)
//
// Quota (JB-4): a fire that would run is refused as skipped_quota when the
// org has used limit.job_fires_monthly. The limits come from bots-worker on
// every sync and run; the count is the org's job_fires in metering this UTC
// month (read at most once a minute) plus what this DO has not flushed yet.
// The DO flushes its count from the alarm with one idempotency key per
// flush, as the datastore does.
//
// Retries (JB-5): an attempt that failed in a way the policy covers (network
// error, timeout, 429, 5xx) waits in `retries` and the alarm runs it after
// the backoff, with the same fire id and so the same Idempotency-Key. While
// it waits the fire is still in flight for the overlap policy.
//
// Agent runs (JB-11, design §7): the agent action queues a run in
// agent-runtime-worker and returns. The fire stays in flight (its lease is
// max_minutes and a little more, held longer while the run waits for an
// approval) until the run reports that it ended; its run id, reported when
// it starts, makes its store writes this job's own. A run that never
// reports is interrupted when its lease runs out.
//
// "Exactly one fire per slot": before acting, the DO inserts (job_id, slot);
// a conflict means it already fired, so a second alarm, a restart or a
// sweeper nudge never doubles it. A crash after the insert is a missed fire,
// never a double one; its lease runs out and it is recorded as interrupted.
//
// Events (JB-9, design §2.2): an answered prompt or a store write is matched
// against every live job's prompt and store triggers. With no debounce it
// fires at once in its own slot (the same event told twice fires once);
// otherwise it opens or joins the job's window, which fires once when the
// window closes with every event in it (the newest 50). A store write whose
// `by` is a run this job started fires it again only while the chain is
// shorter than policy.max_chain (default 0: never).

const MINUTE = 60_000;
/** A slot handled later than this after its time counts as missed (catch-up). */
export const LATE_MS = 90_000;
/** Slots are remembered this long. */
const SLOTS_KEEP_MS = 35 * 24 * 3600 * 1000;
/** `catch_up: all` fires at most this many missed slots. */
const CATCH_UP_ALL_MAX = 3;
/** A run's lease: the action's timeout plus this. */
const LEASE_SLACK_MS = 30_000;
/** An inbound webhook's signature is refused again for this long (a replay). */
const NONCE_KEEP_MS = 10 * MINUTE;
/** An agent run's lease: max_minutes and this, for the queue and the report. */
const AGENT_LEASE_SLACK_MS = 5 * MINUTE;
/** A run's chain marker is kept this long: its writes come while it runs. */
const CHAIN_KEEP_MS = 24 * 3600 * 1000;

/** An open debounce window, as `pending.events` keeps it. */
interface Window {
  reason: "prompt" | "store";
  events: EventFact[];
  dropped: number;
  depth: number;
  debounceMs: number;
}
/** The org's metered fires are read again after this. */
const USAGE_CACHE_MS = 60_000;

interface JobRowDo {
  job_id: string;
  name: string;
  spec: string;
  spec_version: number;
  enabled: number;
  tz: string;
  next_at: number | null;
  cursor_at: number;
  paused_reason: string | null;
  deleted: number;
  failures: number;
  last_fire_at: number | null;
  last_outcome: string | null;
  synced_next_at: number | null;
}

interface PlannedFire {
  slot: string;
  reason: JobFireReason;
  labels: string[];
  params: Record<string, unknown>;
  events: unknown[];
  /** Events past the 50 the fire carries (JB-9). */
  eventsDropped?: number;
  /** How many own-run events led here (max_chain, JB-9). */
  depth?: number;
  dryRun: boolean;
  by: string | null;
  at: number;
}

export class JobsError extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

const STATUS = { invalid: 400, not_found: 404, conflict: 409 } as const;
/** The UTC month of a time, YYYY-MM: a per_job thread lasts one. */
const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export class AgentJobs extends DurableObject<Env> {
  private sql: SqlStorage;
  /** The clock; tests move it. */
  clock: () => number = () => Date.now();
  /** The outbound fetch and DNS of the http action; tests replace them. */
  fetcher: Fetcher = (input, init) => fetch(input, init);
  resolver: ((host: string) => Promise<string[]>) | undefined = undefined;
  /** What a fire does; tests replace it (an agent run's id, JB-9). */
  actionRunner: (ctx: FireContext) => Promise<ActionResult> = runAction;
  private repoCache: JobsRepository | null | undefined;
  /** The org's metered fires this month, as last read: { month, n, at }. */
  private usage: { month: string; n: number; at: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, name TEXT NOT NULL, spec TEXT NOT NULL, spec_version INTEGER NOT NULL, enabled INTEGER NOT NULL, tz TEXT NOT NULL, next_at INTEGER, cursor_at INTEGER NOT NULL, paused_reason TEXT, deleted INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, last_fire_at INTEGER, last_outcome TEXT, synced_next_at INTEGER)`,
      );
      this.sql.exec(`CREATE TABLE IF NOT EXISTS slots (job_id TEXT NOT NULL, slot TEXT NOT NULL, fire_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (job_id, slot))`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS slots_at ON slots (at)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS pending (job_id TEXT PRIMARY KEY, opened_at INTEGER NOT NULL, events TEXT NOT NULL, labels TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS inflight (fire_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, started_at INTEGER NOT NULL, attempt INTEGER NOT NULL, lease_until INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS waiting (job_id TEXT PRIMARY KEY, fire TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS retries (fire_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, fire TEXT NOT NULL, attempt INTEGER NOT NULL, due_at INTEGER NOT NULL)`);
      // The pre-JB-9 event inbox: every event kind has its trigger now.
      this.sql.exec(`DROP TABLE IF EXISTS inbox`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS notices (job_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS nonces (signature TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS chains (marker TEXT NOT NULL, job_id TEXT NOT NULL, depth INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (marker, job_id))`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS runs (fire_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, fire TEXT NOT NULL, attempt INTEGER NOT NULL, started_at INTEGER NOT NULL, run_id TEXT)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS threads (job_id TEXT NOT NULL, month TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (job_id, month))`);
    });
  }

  /** POST with a JobsRequest body (and tenant) → { data } or { error }. */
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    let body: JobsRequest & { tenant?: JobsTenant };
    try {
      body = (await request.json()) as JobsRequest & { tenant?: JobsTenant };
    } catch {
      return Response.json({ error: { code: "invalid", message: "The body is not JSON." } }, { status: 400 });
    }
    try {
      return Response.json({ data: await this.call(body) });
    } catch (e) {
      if (e instanceof JobsError) return Response.json({ error: { code: e.code, message: e.message } }, { status: STATUS[e.code] });
      console.error("agent-jobs: unhandled", e instanceof Error ? e.message : "error");
      return Response.json({ error: { code: "internal_error", message: "Internal error" } }, { status: 500 });
    }
  }

  async call(req: JobsRequest & { tenant?: JobsTenant }): Promise<unknown> {
    if (!req || typeof req !== "object") throw new JobsError("invalid", "A request is an object with an op.");
    this.noteTenant(req.tenant);
    if ("limits" in req && req.limits) this.noteLimits(req.limits);
    switch (req.op) {
      case "sync": {
        const state = this.sync(req.job);
        await this.arm();
        await this.copyBack();
        return state;
      }
      case "run": {
        const job = this.job(req.jobId);
        if (!job || job.deleted) throw new JobsError("not_found", "No such job.");
        const fireId = crypto.randomUUID();
        const fire = await this.fire(job, {
          slot: `manual:${fireId}`,
          reason: "manual",
          labels: [],
          params: req.params ?? {},
          events: [],
          dryRun: req.dryRun ?? false,
          by: req.by,
          at: this.clock(),
        }, fireId);
        await this.arm();
        await this.copyBack();
        await this.flushFires();
        return { fire };
      }
      case "event": {
        if (req.kind === "prompt" || req.kind === "store") {
          const out = await this.onEvent(req);
          await this.arm();
          await this.copyBack();
          await this.flushFires();
          return out;
        }
        if (req.kind === "webhook") {
          const out = await this.onWebhook(req);
          await this.arm();
          await this.copyBack();
          await this.flushFires();
          return out;
        }
        throw new JobsError("invalid", "An event is a prompt answer, a store write or a webhook.");
      }
      case "report":
        return this.onReport(req);
      case "nudge": {
        for (const j of req.jobs ?? []) this.sync(j);
        const fired = await this.tick();
        return { fired };
      }
      case "state":
        return { jobs: this.allJobs().map((j) => this.stateOf(j)) };
      default:
        throw new JobsError("invalid", `Unknown op "${(req as { op?: unknown }).op}".`);
    }
  }

  override async alarm(): Promise<void> {
    await this.tick();
  }

  // ── sync ────────────────────────────────────────────────

  /** Take a job's definition; an older spec_version than the DO has is ignored. */
  sync(j: SyncedJob): JobState {
    if (!j || typeof j.id !== "string" || typeof j.specVersion !== "number") throw new JobsError("invalid", "A job needs id and specVersion.");
    const now = this.clock();
    const cur = this.job(j.id);
    if (cur && cur.spec_version > j.specVersion) return this.stateOf(cur);
    if (cur && cur.deleted) return this.stateOf(cur);
    if (j.deleted) {
      this.sql.exec(`UPDATE jobs SET deleted = 1, enabled = 0, next_at = NULL, spec_version = ? WHERE job_id = ?`, j.specVersion, j.id);
      if (!cur) {
        this.sql.exec(
          `INSERT INTO jobs (job_id, name, spec, spec_version, enabled, tz, cursor_at, deleted) VALUES (?, ?, '{}', ?, 0, 'UTC', ?, 1)`,
          j.id,
          j.name ?? "",
          j.specVersion,
          now,
        );
      }
      this.sql.exec(`DELETE FROM waiting WHERE job_id = ?`, j.id);
      this.sql.exec(`DELETE FROM pending WHERE job_id = ?`, j.id);
      return this.stateOf(this.job(j.id)!);
    }
    const spec = JSON.stringify(j.spec);
    const changed = !cur || cur.spec_version !== j.specVersion;
    // A new or changed job looks forward from now: edits never catch up.
    const cursor = changed ? now : cur.cursor_at;
    // Resuming a paused job clears its failure count (design §9).
    const failures = cur && cur.paused_reason && !j.pausedReason ? 0 : (cur?.failures ?? 0);
    if (cur) {
      this.sql.exec(
        `UPDATE jobs SET name = ?, spec = ?, spec_version = ?, enabled = ?, tz = ?, paused_reason = ?, cursor_at = ?, failures = ? WHERE job_id = ?`,
        j.name,
        spec,
        j.specVersion,
        j.enabled ? 1 : 0,
        j.tz,
        j.pausedReason,
        cursor,
        failures,
        j.id,
      );
    } else {
      this.sql.exec(
        `INSERT INTO jobs (job_id, name, spec, spec_version, enabled, tz, cursor_at, paused_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        j.id,
        j.name,
        spec,
        j.specVersion,
        j.enabled ? 1 : 0,
        j.tz,
        cursor,
        j.pausedReason,
      );
    }
    const row = this.job(j.id)!;
    this.plan(row);
    return this.stateOf(this.job(j.id)!);
  }

  /** Recompute a job's next_at from its cursor. */
  private plan(row: JobRowDo): void {
    let next: number | null = null;
    if (row.enabled && !row.deleted) {
      const spec = JSON.parse(row.spec) as JobSpec;
      next = planNext(spec.triggers ?? [], row.tz, row.cursor_at)?.at ?? null;
    }
    this.sql.exec(`UPDATE jobs SET next_at = ? WHERE job_id = ?`, next, row.job_id);
  }

  // ── the alarm loop ──────────────────────────────────────

  /** Fire every job whose time has come, clear expired leases, re-arm. */
  async tick(): Promise<FireSummary[]> {
    const now = this.clock();
    const fired: FireSummary[] = [];
    await this.expireLeases(now);
    await this.runRetries(now);
    fired.push(...(await this.closeWindows(now)));
    const due = this.sql
      .exec(`SELECT * FROM jobs WHERE enabled = 1 AND deleted = 0 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at`, now)
      .toArray() as unknown as JobRowDo[];
    for (const row of due) {
      for (const f of this.dueFires(row, now)) {
        const summary = await this.fire(this.job(row.job_id)!, f);
        if (summary) fired.push(summary);
      }
      this.sql.exec(`UPDATE jobs SET cursor_at = ? WHERE job_id = ?`, now, row.job_id);
      this.plan(this.job(row.job_id)!);
    }
    this.sql.exec(`DELETE FROM slots WHERE at < ?`, now - SLOTS_KEEP_MS);
    this.sql.exec(`DELETE FROM chains WHERE at < ?`, now - CHAIN_KEEP_MS);
    await this.arm();
    await this.copyBack();
    await this.flushFires();
    return fired;
  }

  /** The slots to fire for a job now, with the catch-up policy (design §4). */
  private dueFires(row: JobRowDo, now: number): PlannedFire[] {
    const spec = JSON.parse(row.spec) as JobSpec;
    const slots = slotsBetween(spec.triggers ?? [], row.tz, row.cursor_at, now, 1000);
    if (!slots.length) return [];
    const onTime = slots.filter((s) => now - s.at <= LATE_MS);
    const late = slots.filter((s) => now - s.at > LATE_MS);
    const policy = spec.policy;
    const window = (policy?.catch_up_window ?? 60) * MINUTE;
    const mk = (s: (typeof slots)[number], catchUp: boolean): PlannedFire => ({
      slot: s.slot,
      reason: catchUp ? "catch_up" : s.reason,
      labels: s.labels,
      params: s.params,
      events: [],
      dryRun: policy?.dry_run ?? false,
      by: null,
      at: s.at,
    });
    const out: PlannedFire[] = [];
    const mode = policy?.catch_up ?? "latest";
    if (mode === "all") {
      for (const s of late.slice(-CATCH_UP_ALL_MAX)) out.push(mk(s, true));
    } else if (mode === "latest" && !onTime.length && late.length) {
      const last = late[late.length - 1]!;
      if (now - last.at <= window) out.push(mk(last, true));
    }
    for (const s of onTime) out.push(mk(s, false));
    return out;
  }

  /**
   * One fire: claim the slot, apply the policy (paused, overlap), run the
   * action under a lease, record it. Returns null if the slot already fired.
   */
  private async fire(job: JobRowDo, f: PlannedFire, fireId: string = crypto.randomUUID()): Promise<FireSummary | null> {
    const now = this.clock();
    const claimed = this.sql
      .exec(`INSERT OR IGNORE INTO slots (job_id, slot, fire_id, at) VALUES (?, ?, ?, ?) RETURNING fire_id`, job.job_id, f.slot, fireId, f.at)
      .toArray();
    if (!claimed.length) return null;
    const spec = JSON.parse(job.spec) as JobSpec;

    if (job.paused_reason && f.reason !== "manual") return this.record(job, fireId, f, "skipped_paused", now, "the job is paused");

    const inflight = [
      ...this.sql.exec(`SELECT fire_id FROM inflight WHERE job_id = ? AND lease_until > ?`, job.job_id, now).toArray(),
      ...this.sql.exec(`SELECT fire_id FROM retries WHERE job_id = ?`, job.job_id).toArray(),
    ];
    const overlap = spec.policy?.overlap ?? "skip";
    if (inflight.length && overlap !== "allow") {
      if (overlap === "queue" && !this.sql.exec(`SELECT job_id FROM waiting WHERE job_id = ?`, job.job_id).toArray().length) {
        this.sql.exec(`INSERT INTO waiting (job_id, fire) VALUES (?, ?)`, job.job_id, JSON.stringify({ ...f, fireId }));
        return { id: fireId, jobId: job.job_id, reason: f.reason, slot: f.slot, labels: f.labels, dryRun: f.dryRun, outcome: "running", error: null };
      }
      return this.record(job, fireId, f, "skipped_overlap", now, "a run of this job is still in flight");
    }
    const over = await this.overQuota(f.dryRun);
    if (over !== null) return this.record(job, fireId, f, "skipped_quota", now, `the organization has used its ${over} job fires this month (limit.job_fires_monthly)`);
    // A plan without agent runs (a downgrade after the job was saved) stops its agent fires (JB-12).
    if (spec.action.kind === "agent" && !f.dryRun && this.limits().agentRuns === false) {
      return this.record(job, fireId, f, "skipped_quota", now, "this plan does not include jobs that run the agent (limit.job_agent_runs)");
    }
    return this.execute(job, spec, fireId, f);
  }

  private async execute(job: JobRowDo, spec: JobSpec, fireId: string, f: PlannedFire, attempt = 1): Promise<FireSummary> {
    const started = this.clock();
    const lease =
      spec.action.kind === "http"
        ? spec.action.timeout_seconds * 1000 + LEASE_SLACK_MS
        : spec.action.kind === "agent" && !f.dryRun
          ? (spec.action.max_minutes ?? 10) * MINUTE + AGENT_LEASE_SLACK_MS
          : 30_000 + LEASE_SLACK_MS;
    this.sql.exec(`INSERT INTO inflight (fire_id, job_id, started_at, attempt, lease_until) VALUES (?, ?, ?, ?, ?)`, fireId, job.job_id, started, attempt, started + lease);
    const repo = this.repo();
    const tenant = this.tenant();
    // A fire that runs is metered (job_fires) once, whatever its retries; a dry run calls nothing and is not.
    if (!f.dryRun && attempt === 1) this.sql.exec(`INSERT INTO meta (k, v) VALUES ('unflushed_fires', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)`);
    if (repo && tenant && attempt === 1) {
      await repo.insertFire({
        id: fireId,
        orgId: tenant.orgId,
        projectId: tenant.projectId,
        jobId: job.job_id,
        reason: f.reason,
        slot: f.slot,
        labels: f.labels,
        events: f.events,
        dryRun: f.dryRun,
        outcome: "running",
        startedAt: iso(started)!,
        by: f.by,
      });
    }
    let result: ActionResult;
    try {
      const ctx: FireContext = {
        env: this.env,
        tenant,
        job: { id: job.job_id, name: job.name, tz: job.tz, spec },
        fire: { id: fireId, ...f },
        attempt,
        now: this.clock,
        fetch: this.fetcher,
        ...(this.resolver ? { resolve: this.resolver } : {}),
        ...(spec.action.kind === "agent" && spec.action.thread === "per_job" ? { jobThread: this.jobThread(job.job_id, spec.action.channel ?? null, started) } : {}),
      };
      result = await this.actionRunner(ctx);
    } catch (e) {
      result = { outcome: "failed", error: e instanceof Error ? e.message.slice(0, 500) : "the action failed" };
    }
    // An agent run was queued: the fire is in flight until the run reports (JB-11).
    if (result.deferred) {
      this.sql.exec(`INSERT OR REPLACE INTO runs (fire_id, job_id, fire, attempt, started_at) VALUES (?, ?, ?, ?, ?)`, fireId, job.job_id, JSON.stringify(f), attempt, started);
      if (spec.action.kind === "agent" && spec.action.thread === "per_job" && result.thread) {
        this.sql.exec(`INSERT OR REPLACE INTO threads (job_id, month, channel, ts) VALUES (?, ?, ?, ?)`, job.job_id, utcMonth(started), result.thread.channel, result.thread.ts);
      }
      return { id: fireId, jobId: job.job_id, reason: f.reason, slot: f.slot, labels: f.labels, dryRun: f.dryRun, outcome: "running", error: null };
    }
    return this.finish(job, spec, fireId, f, result, attempt, started);
  }

  /** A fire's action is done (or its agent run ended): record it, then run what queued behind it. */
  private async finish(job: JobRowDo, spec: JobSpec, fireId: string, f: PlannedFire, result: ActionResult, attempt: number, started: number): Promise<FireSummary> {
    const repo = this.repo();
    const ended = this.clock();
    this.sql.exec(`DELETE FROM inflight WHERE fire_id = ?`, fireId);
    this.sql.exec(`DELETE FROM runs WHERE fire_id = ?`, fireId);
    // The run this fire started: its writes are this job's own (design §2.2).
    if (result.runId) {
      this.sql.exec(
        `INSERT INTO chains (marker, job_id, depth, at) VALUES (?, ?, ?, ?) ON CONFLICT (marker, job_id) DO UPDATE SET depth = excluded.depth, at = excluded.at`,
        `run:${result.runId}`,
        job.job_id,
        f.depth ?? 0,
        ended,
      );
    }
    // job_http_seconds (design §8): the time each http attempt that went out took.
    if (spec.action.kind === "http" && !f.dryRun && typeof result.durationMs === "number" && result.durationMs > 0) {
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('unflushed_http_ms', ?) ON CONFLICT (k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + ? AS TEXT)`, String(Math.round(result.durationMs)), Math.round(result.durationMs));
    }
    const retry = spec.policy?.retry ?? "none";
    if (result.retryable && retry !== "none" && attempt < maxAttempts(retry)) {
      // Not finished: the next attempt waits for the alarm (design §5).
      const due = ended + retryDelayMs(retry, attempt + 1, result.retryAfterMs ?? null);
      this.sql.exec(`INSERT OR REPLACE INTO retries (fire_id, job_id, fire, attempt, due_at) VALUES (?, ?, ?, ?, ?)`, fireId, job.job_id, JSON.stringify(f), attempt + 1, due);
      await repo?.noteAttempt(fireId, attempt, { httpStatus: result.httpStatus ?? null, error: result.error ?? null });
      return { id: fireId, jobId: job.job_id, reason: f.reason, slot: f.slot, labels: f.labels, dryRun: f.dryRun, outcome: "running", error: result.error ?? null };
    }
    this.noteOutcome(job.job_id, result.outcome, ended);
    if (repo) {
      await repo.finishFire(fireId, {
        outcome: result.outcome,
        endedAt: iso(ended)!,
        httpStatus: result.httpStatus ?? null,
        durationMs: result.durationMs ?? ended - started,
        responseExcerpt: result.responseExcerpt ?? null,
        captured: result.captured ?? null,
        runId: result.runId ?? null,
        error: result.error ?? null,
        attempt,
      });
    }
    await this.afterFire({
      jobId: job.job_id,
      name: job.name,
      fireId,
      reason: f.reason,
      slot: f.slot,
      outcome: result.outcome,
      attempt,
      dryRun: f.dryRun,
      httpStatus: result.httpStatus ?? null,
      error: result.error ?? null,
    });
    // A fire queued behind this one (overlap: queue) runs now.
    const waiting = this.sql.exec(`SELECT fire FROM waiting WHERE job_id = ?`, job.job_id).toArray()[0];
    if (waiting) {
      this.sql.exec(`DELETE FROM waiting WHERE job_id = ?`, job.job_id);
      const next = JSON.parse(String(waiting.fire)) as PlannedFire & { fireId: string };
      const fresh = this.job(job.job_id);
      if (fresh && !fresh.deleted) await this.execute(fresh, JSON.parse(fresh.spec) as JobSpec, next.fireId, next);
    }
    return { id: fireId, jobId: job.job_id, reason: f.reason, slot: f.slot, labels: f.labels, dryRun: f.dryRun, outcome: result.outcome, error: result.error ?? null };
  }

  /**
   * An agent run's report (JB-11): `started` names its run (its store
   * writes are this job's own from then on), `waiting` holds the fire's
   * lease while an approval is open, `ended` finishes the fire. A report
   * for a fire that is no longer in flight (its lease ran out) is ignored.
   */
  private async onReport(r: AgentRunReport): Promise<{ recorded: boolean }> {
    if (!r || typeof r.fireId !== "string" || typeof r.jobId !== "string") throw new JobsError("invalid", "A report names its job and fire.");
    const row = this.sql.exec(`SELECT * FROM runs WHERE fire_id = ? AND job_id = ?`, r.fireId, r.jobId).toArray()[0];
    if (!row) return { recorded: false };
    const now = this.clock();
    const f = JSON.parse(String(row.fire)) as PlannedFire;
    if (r.state === "started") {
      if (typeof r.runId !== "string" || !r.runId) throw new JobsError("invalid", "A started run names its run id.");
      this.sql.exec(`UPDATE runs SET run_id = ? WHERE fire_id = ?`, r.runId, r.fireId);
      this.sql.exec(
        `INSERT INTO chains (marker, job_id, depth, at) VALUES (?, ?, ?, ?) ON CONFLICT (marker, job_id) DO UPDATE SET depth = excluded.depth, at = excluded.at`,
        `run:${r.runId}`,
        r.jobId,
        f.depth ?? 0,
        now,
      );
      return { recorded: true };
    }
    if (r.state === "waiting") {
      const until = typeof r.until === "number" && Number.isFinite(r.until) ? r.until : now;
      this.sql.exec(`UPDATE inflight SET lease_until = MAX(lease_until, ?) WHERE fire_id = ?`, until + AGENT_LEASE_SLACK_MS, r.fireId);
      await this.arm();
      return { recorded: true };
    }
    if (r.state !== "ended") throw new JobsError("invalid", `Unknown run state "${String(r.state)}".`);
    const outcomes: JobFireOutcome[] = ["succeeded", "failed", "timed_out", "denied"];
    const outcome = outcomes.includes(r.outcome as JobFireOutcome) ? (r.outcome as JobFireOutcome) : "failed";
    const job = this.job(r.jobId);
    if (!job) {
      this.sql.exec(`DELETE FROM runs WHERE fire_id = ?`, r.fireId);
      this.sql.exec(`DELETE FROM inflight WHERE fire_id = ?`, r.fireId);
      return { recorded: false };
    }
    const runId = r.runId ?? (row.run_id === null || row.run_id === undefined ? null : String(row.run_id));
    await this.finish(job, JSON.parse(job.spec) as JobSpec, r.fireId, f, { outcome, runId, error: r.error ? String(r.error).slice(0, 500) : null }, Number(row.attempt), Number(row.started_at));
    await this.arm();
    await this.copyBack();
    await this.flushFires();
    return { recorded: true };
  }

  /** The job's thread in this channel this UTC month (thread per_job: a new one each month). */
  private jobThread(jobId: string, channel: string | null, at: number): string | null {
    const row = this.sql.exec(`SELECT channel, ts FROM threads WHERE job_id = ? AND month = ?`, jobId, utcMonth(at)).toArray()[0];
    this.sql.exec(`DELETE FROM threads WHERE job_id = ? AND month < ?`, jobId, utcMonth(at));
    return row && String(row.channel) === channel ? String(row.ts) : null;
  }

  /** A fire that did not run (skipped): one finished history row. */
  private async record(job: JobRowDo, fireId: string, f: PlannedFire, outcome: JobFireOutcome, now: number, error: string): Promise<FireSummary> {
    const repo = this.repo();
    const tenant = this.tenant();
    if (repo && tenant) {
      await repo.insertFire({
        id: fireId,
        orgId: tenant.orgId,
        projectId: tenant.projectId,
        jobId: job.job_id,
        reason: f.reason,
        slot: f.slot,
        labels: f.labels,
        events: f.events,
        dryRun: f.dryRun,
        outcome,
        startedAt: iso(now)!,
        endedAt: iso(now),
        error,
        by: f.by,
      });
    }
    this.sql.exec(`UPDATE jobs SET last_fire_at = ?, last_outcome = ? WHERE job_id = ?`, now, outcome, job.job_id);
    return { id: fireId, jobId: job.job_id, reason: f.reason, slot: f.slot, labels: f.labels, dryRun: f.dryRun, outcome, error };
  }

  private noteOutcome(jobId: string, outcome: JobFireOutcome, at: number): void {
    const failed = outcome === "failed" || outcome === "timed_out" || outcome === "relay_closed";
    this.sql.exec(
      `UPDATE jobs SET last_fire_at = ?, last_outcome = ?, failures = CASE WHEN ? THEN failures + 1 WHEN ? THEN 0 ELSE failures END WHERE job_id = ?`,
      at,
      outcome,
      failed ? 1 : 0,
      outcome === "succeeded" ? 1 : 0,
      jobId,
    );
  }

  /**
   * A finished fire (JB-8, design §9): its event; on a failure, the
   * auto-pause once pause_after_failures failures are in a row (one notice,
   * whatever the hour), else a failure notice at most once an hour per job.
   * Notices and events are best-effort: a fire never fails because of them.
   */
  private async afterFire(f: FinishedFire): Promise<void> {
    const tenant = this.tenant();
    if (!tenant || !this.env.PLATFORM_DB) return;
    const db = createSqlExecutor(this.env.PLATFORM_DB);
    await emitFireEvent(db, tenant, f);
    if (!FAILED_OUTCOMES.has(f.outcome)) return;
    const job = this.job(f.jobId);
    if (!job || job.deleted) return;
    const spec = JSON.parse(job.spec) as JobSpec;
    const limit = spec.policy?.pause_after_failures ?? 5;
    const now = this.clock();
    const agentName = await this.repo()?.agentName(tenant.orgId, tenant.projectId).catch(() => null) ?? null;
    if (!job.paused_reason && job.failures >= limit) {
      await this.autoPause(job, tenant);
      await emitAutoPause(db, tenant, job.job_id, job.failures);
      if (await postNotice(this.env, db, tenant.orgId, noticeText(this.env, tenant, agentName, f, job.failures))) {
        this.sql.exec(`INSERT OR REPLACE INTO notices (job_id, at) VALUES (?, ?)`, job.job_id, now);
      }
      return;
    }
    const last = this.sql.exec(`SELECT at FROM notices WHERE job_id = ?`, job.job_id).toArray()[0]?.at as number | undefined;
    if (last !== undefined && now - last < NOTICE_EVERY_MS) return;
    if (await postNotice(this.env, db, tenant.orgId, noticeText(this.env, tenant, agentName, f, null))) {
      this.sql.exec(`INSERT OR REPLACE INTO notices (job_id, at) VALUES (?, ?)`, job.job_id, now);
    }
  }

  /**
   * Pause a job for its failures: here at once (the next slot is
   * skipped_paused), and in D1, which bumps its version so a sync from
   * before the pause cannot undo it. Resuming (bots-worker) clears it.
   */
  private async autoPause(job: JobRowDo, tenant: JobsTenant): Promise<void> {
    this.sql.exec(`UPDATE jobs SET paused_reason = 'failures' WHERE job_id = ?`, job.job_id);
    try {
      const row = await this.repo()?.updateJob(tenant.orgId, job.job_id, null, { pausedReason: "failures" }, "jobs-worker");
      if (row && typeof row !== "string") this.sql.exec(`UPDATE jobs SET spec_version = MAX(spec_version, ?) WHERE job_id = ?`, row.specVersion, job.job_id);
    } catch (e) {
      console.error("agent-jobs: auto-pause not copied to D1", e instanceof Error ? e.message : "error");
    }
  }

  /** A lease that ran out is a run that was interrupted (risk 1): failed, never re-run. */
  private async expireLeases(now: number): Promise<void> {
    const gone = this.sql.exec(`SELECT fire_id, job_id, attempt FROM inflight WHERE lease_until <= ?`, now).toArray();
    for (const g of gone) {
      this.sql.exec(`DELETE FROM inflight WHERE fire_id = ?`, g.fire_id);
      const run = this.sql.exec(`SELECT run_id FROM runs WHERE fire_id = ?`, g.fire_id).toArray()[0];
      this.sql.exec(`DELETE FROM runs WHERE fire_id = ?`, g.fire_id);
      this.noteOutcome(String(g.job_id), "failed", now);
      const runId = run?.run_id === null || run?.run_id === undefined ? null : String(run.run_id);
      await this.repo()?.finishFire(String(g.fire_id), { outcome: "failed", endedAt: iso(now)!, error: run ? "the agent run did not report its end in time" : "interrupted", ...(runId ? { runId } : {}) });
      const job = this.job(String(g.job_id));
      if (job) {
        const slot = String(this.sql.exec(`SELECT slot FROM slots WHERE fire_id = ?`, g.fire_id).toArray()[0]?.slot ?? "");
        const reason = (slot.split(":")[0] || "manual") as JobFireReason;
        await this.afterFire({ jobId: job.job_id, name: job.name, fireId: String(g.fire_id), reason, slot, outcome: "failed", attempt: Number(g.attempt), dryRun: false, httpStatus: null, error: "interrupted" });
      }
    }
  }

  /** Run the retries whose backoff is over (JB-5). A deleted or disabled job's retry ends the fire as failed. */
  private async runRetries(now: number): Promise<void> {
    const due = this.sql.exec(`SELECT * FROM retries WHERE due_at <= ? ORDER BY due_at`, now).toArray();
    for (const r of due) {
      const fireId = String(r.fire_id);
      this.sql.exec(`DELETE FROM retries WHERE fire_id = ?`, fireId);
      const job = this.job(String(r.job_id));
      const f = JSON.parse(String(r.fire)) as PlannedFire;
      if (!job || job.deleted || !job.enabled || (job.paused_reason && f.reason !== "manual")) {
        const why = !job || job.deleted ? "the job was deleted" : !job.enabled ? "the job was disabled" : "the job was paused";
        if (job) this.noteOutcome(job.job_id, "failed", now);
        await this.repo()?.finishFire(fireId, { outcome: "failed", endedAt: iso(now)!, error: `${why} before the retry`, attempt: Number(r.attempt) - 1 });
        continue;
      }
      await this.execute(job, JSON.parse(job.spec) as JobSpec, fireId, f, Number(r.attempt));
    }
  }

  // ── events: prompt and store triggers (JB-9) ────────────

  /** Match one event against every live job; fire now or open/join a window. */
  private async onEvent(req: JobEventCall): Promise<{ accepted: boolean; fired: FireSummary[]; waiting: string[] }> {
    const fact = eventFact(req.kind, req.facts);
    if (!fact) throw new JobsError("invalid", "An event's facts are a prompt answer or a store write.");
    const now = this.clock();
    const fired: FireSummary[] = [];
    const waiting: string[] = [];
    const jobs = this.sql.exec(`SELECT * FROM jobs WHERE enabled = 1 AND deleted = 0`).toArray() as unknown as JobRowDo[];
    for (const job of jobs) {
      const spec = JSON.parse(job.spec) as JobSpec;
      const hits = matchingTriggers(spec, fact).filter((t) => t.kind !== "store" || this.whereHolds(t.where, req.value));
      if (!hits.length) continue;
      // The own-run rule: a write by a run this job started.
      let depth = 0;
      if (fact.kind === "store") {
        const chain = this.sql.exec(`SELECT depth FROM chains WHERE marker = ? AND job_id = ?`, fact.by, job.job_id).toArray()[0];
        if (chain) {
          const d = Number(chain.depth);
          if (d >= (spec.policy?.max_chain ?? 0)) continue;
          depth = d + 1;
        }
      }
      const debounceMs = Math.max(...hits.map(debounceSeconds)) * 1000;
      if (debounceMs > 0) {
        this.joinWindow(job.job_id, fact, depth, debounceMs, now);
        waiting.push(job.job_id);
        continue;
      }
      const summary = await this.fire(job, {
        slot: eventSlot(fact),
        reason: fact.kind,
        labels: [],
        params: {},
        events: [fact],
        depth,
        dryRun: spec.policy?.dry_run ?? false,
        by: null,
        at: now,
      });
      if (summary) fired.push(summary);
    }
    return { accepted: true, fired, waiting };
  }

  /**
   * An inbound webhook, already verified by the door (JB-10, design §2.3):
   * refused as a replay if its signature was seen in the last 10 minutes,
   * otherwise one fire of the job at once, its body in `fire.events[0].body`.
   */
  private async onWebhook(req: JobEventCall & { nonce?: unknown }): Promise<{ accepted: boolean; replay?: boolean; fired: FireSummary[]; waiting: string[] }> {
    const now = this.clock();
    const facts = req.facts as { kind?: unknown; trigger?: unknown; at?: unknown; body?: unknown };
    if (typeof req.nonce !== "string" || !/^[0-9a-f]{64}$/.test(req.nonce) || typeof req.jobId !== "string" || facts?.kind !== "webhook" || typeof facts.trigger !== "string") {
      throw new JobsError("invalid", "A webhook event names its job, trigger and signature.");
    }
    this.sql.exec(`DELETE FROM nonces WHERE at < ?`, now - NONCE_KEEP_MS);
    const fresh = this.sql.exec(`INSERT OR IGNORE INTO nonces (signature, at) VALUES (?, ?) RETURNING signature`, req.nonce, now).toArray();
    if (!fresh.length) return { accepted: false, replay: true, fired: [], waiting: [] };
    const job = this.job(req.jobId);
    if (!job || job.deleted || !job.enabled) return { accepted: true, fired: [], waiting: [] };
    const spec = JSON.parse(job.spec) as JobSpec;
    if (!(spec.triggers ?? []).some((t) => t.kind === "webhook" && t.id === facts.trigger)) return { accepted: true, fired: [], waiting: [] };
    const summary = await this.fire(job, {
      slot: `webhook:${req.nonce.slice(0, 32)}`,
      reason: "webhook",
      labels: [],
      params: {},
      events: [{ kind: "webhook", trigger: facts.trigger, at: typeof facts.at === "string" ? facts.at : new Date(now).toISOString(), body: facts.body ?? null }],
      dryRun: spec.policy?.dry_run ?? false,
      by: null,
      at: now,
    });
    return { accepted: true, fired: summary ? [summary] : [], waiting: [] };
  }

  /** A store trigger's `where` over the new value: the datastore's own SQL, run here. */
  private whereHolds(where: unknown, value: unknown): boolean {
    if (!Array.isArray(where) || where.length === 0) return true;
    // A delete or an expiry has no new value to filter.
    if (value === undefined) return false;
    try {
      const w = compileWhere(where);
      const row = this.sql.exec(`WITH v (value) AS (SELECT ?) SELECT (${w.sql}) AS m FROM v`, JSON.stringify(value), ...w.params).toArray()[0];
      return Boolean(row && Number(row.m));
    } catch {
      return false;
    }
  }

  private joinWindow(jobId: string, fact: EventFact, depth: number, debounceMs: number, now: number): void {
    const row = this.sql.exec(`SELECT opened_at, events FROM pending WHERE job_id = ?`, jobId).toArray()[0];
    if (!row) {
      const w: Window = { reason: fact.kind, events: [fact], dropped: 0, depth, debounceMs };
      this.sql.exec(`INSERT INTO pending (job_id, opened_at, events, labels) VALUES (?, ?, ?, '[]')`, jobId, now, JSON.stringify(w));
      return;
    }
    const w = JSON.parse(String(row.events)) as Window;
    const next = appendEvent(w.events, w.dropped, fact);
    const merged: Window = { ...w, events: next.events, dropped: next.dropped, depth: Math.max(w.depth, depth) };
    this.sql.exec(`UPDATE pending SET events = ? WHERE job_id = ?`, JSON.stringify(merged), jobId);
  }

  private windows(): Array<{ jobId: string; openedAt: number; dueAt: number; w: Window }> {
    return this.sql
      .exec(`SELECT job_id, opened_at, events FROM pending`)
      .toArray()
      .map((r) => {
        const w = JSON.parse(String(r.events)) as Window;
        return { jobId: String(r.job_id), openedAt: Number(r.opened_at), dueAt: Number(r.opened_at) + (w.debounceMs ?? 0), w };
      });
  }

  /** Fire every window whose debounce has run out, once, with all its events. */
  private async closeWindows(now: number): Promise<FireSummary[]> {
    const fired: FireSummary[] = [];
    for (const { jobId, openedAt, dueAt, w } of this.windows()) {
      if (dueAt > now) continue;
      this.sql.exec(`DELETE FROM pending WHERE job_id = ?`, jobId);
      const job = this.job(jobId);
      if (!job || job.deleted || !job.enabled) continue;
      const spec = JSON.parse(job.spec) as JobSpec;
      const summary = await this.fire(job, {
        slot: `${w.reason}:window:${openedAt}`,
        reason: w.reason,
        labels: [],
        params: {},
        events: w.events,
        eventsDropped: w.dropped,
        depth: w.depth,
        dryRun: spec.policy?.dry_run ?? false,
        by: null,
        at: dueAt,
      });
      if (summary) fired.push(summary);
    }
    return fired;
  }

  /** One alarm, at the earliest next_at, lease expiry, retry or debounce window. */
  private async arm(): Promise<void> {
    const next = this.sql.exec(`SELECT MIN(next_at) AS t FROM jobs WHERE enabled = 1 AND deleted = 0`).toArray()[0]?.t as number | null | undefined;
    const lease = this.sql.exec(`SELECT MIN(lease_until) AS t FROM inflight`).toArray()[0]?.t as number | null | undefined;
    const retry = this.sql.exec(`SELECT MIN(due_at) AS t FROM retries`).toArray()[0]?.t as number | null | undefined;
    const windows = this.windows().map((w) => w.dueAt);
    const times = [next, lease, retry, ...windows].filter((t): t is number => typeof t === "number");
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }

  /** next_at, last fire and outcome to D1 for display and the sweeper (design §4). */
  private async copyBack(): Promise<void> {
    const repo = this.repo();
    if (!repo) return;
    const rows = this.sql
      .exec(`SELECT * FROM jobs WHERE deleted = 0`)
      .toArray() as unknown as JobRowDo[];
    for (const r of rows) {
      const synced = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, `synced:${r.job_id}`).toArray()[0]?.v;
      const mark = `${r.next_at}|${r.last_fire_at}|${r.last_outcome}`;
      if (synced === mark) continue;
      try {
        await repo.setSchedule(r.job_id, { nextAt: iso(r.next_at), lastFireAt: iso(r.last_fire_at), lastOutcome: r.last_outcome });
        this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, `synced:${r.job_id}`, mark);
      } catch (e) {
        console.error("agent-jobs: copy back failed", e instanceof Error ? e.message : "error");
      }
    }
  }

  // ── quota and metering (design §8) ──────────────────────

  private meta(k: string): string | null {
    const v = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0]?.v;
    return typeof v === "string" ? v : null;
  }

  private noteLimits(l: JobsLimits): void {
    if (typeof l !== "object" || l === null) return;
    const firesMonthly = typeof l.firesMonthly === "number" && l.firesMonthly >= 0 ? Math.floor(l.firesMonthly) : null;
    const agentRuns = typeof l.agentRuns === "boolean" ? l.agentRuns : undefined;
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('limits', ?)`, JSON.stringify({ firesMonthly, ...(agentRuns !== undefined ? { agentRuns } : {}) }));
  }

  private limits(): JobsLimits {
    const v = this.meta("limits");
    return v ? (JSON.parse(v) as JobsLimits) : { firesMonthly: null };
  }

  /** The limit if this fire would go over it, else null. Dry runs are never refused. */
  private async overQuota(dryRun: boolean): Promise<number | null> {
    const limit = this.limits().firesMonthly;
    if (dryRun || limit === null) return null;
    const used = (await this.meteredThisMonth()) + Number(this.meta("unflushed_fires") ?? 0);
    return used >= limit ? limit : null;
  }

  /** The org's job_fires in metering this UTC month, read at most once a minute. */
  private async meteredThisMonth(): Promise<number> {
    const now = this.clock();
    const month = new Date(now).toISOString().slice(0, 7);
    if (this.usage && this.usage.month === month && now - this.usage.at < USAGE_CACHE_MS) return this.usage.n;
    const repo = this.repo();
    const tenant = this.tenant();
    if (!repo || !tenant) return 0;
    try {
      const n = await repo.firesSince(tenant.orgId, `${month}-01T00:00:00.000Z`);
      this.usage = { month, n, at: now };
      return n;
    } catch (e) {
      console.error("agent-jobs: reading the fire count failed", e instanceof Error ? e.message : "error");
      return this.usage?.month === month ? this.usage.n : 0;
    }
  }

  /**
   * Write the counted fires to metering_usage_records with one idempotency
   * key per flush (a retried flush records nothing twice). On failure the
   * count stays for the next alarm.
   */
  async flushFires(): Promise<void> {
    const fires = Number(this.meta("unflushed_fires") ?? 0);
    const tenant = this.tenant();
    if (!tenant || !this.env.PLATFORM_DB) return;
    await this.flushHttpSeconds(tenant);
    if (!fires) return;
    const seq = Number(this.meta("flush_seq") ?? 0) + 1;
    try {
      const out = await createMeteringRepository(createSqlExecutor(this.env.PLATFORM_DB)).ingestUsageBatch([
        {
          id: crypto.randomUUID(),
          orgId: tenant.orgId,
          projectId: null,
          resourceId: tenant.projectId,
          metric: JOB_FIRES_METRIC,
          quantity: fires,
          idempotencyKey: `jobs:${tenant.projectId}:${seq}`,
          recordedAt: new Date(this.clock()),
          metadata: { source: "jobs" },
        },
      ]);
      const failed = out.ok ? out.value.results.some((r) => !r.ok && r.error.kind !== "conflict") : true;
      if (failed) throw new Error("metering ingest failed");
      // Subtract what was flushed: fires counted during the await stay counted.
      this.sql.exec(`UPDATE meta SET v = CAST(MAX(CAST(v AS INTEGER) - ?, 0) AS TEXT) WHERE k = 'unflushed_fires'`, fires);
      this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('flush_seq', ?)`, String(seq));
      if (this.usage) this.usage.n += fires;
    } catch (e) {
      console.error("agent-jobs: metering flush failed", e instanceof Error ? e.message : "error");
    }
  }

  /** job_http_seconds in whole seconds; the remainder waits for the next flush. */
  private async flushHttpSeconds(tenant: JobsTenant): Promise<void> {
    const ms = Number(this.meta("unflushed_http_ms") ?? 0);
    const seconds = Math.floor(ms / 1000);
    if (seconds < 1) return;
    const seq = Number(this.meta("http_flush_seq") ?? 0) + 1;
    try {
      const out = await createMeteringRepository(createSqlExecutor(this.env.PLATFORM_DB!)).ingestUsageBatch([
        {
          id: crypto.randomUUID(),
          orgId: tenant.orgId,
          projectId: null,
          resourceId: tenant.projectId,
          metric: JOB_HTTP_SECONDS_METRIC,
          quantity: seconds,
          idempotencyKey: `jobs-http:${tenant.projectId}:${seq}`,
          recordedAt: new Date(this.clock()),
          metadata: { source: "jobs" },
        },
      ]);
      const failed = out.ok ? out.value.results.some((r) => !r.ok && r.error.kind !== "conflict") : true;
      if (failed) throw new Error("metering ingest failed");
      this.sql.exec(`UPDATE meta SET v = CAST(MAX(CAST(v AS INTEGER) - ?, 0) AS TEXT) WHERE k = 'unflushed_http_ms'`, seconds * 1000);
      this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('http_flush_seq', ?)`, String(seq));
    } catch (e) {
      console.error("agent-jobs: http seconds flush failed", e instanceof Error ? e.message : "error");
    }
  }

  // ── helpers ─────────────────────────────────────────────

  private job(id: string): JobRowDo | null {
    return (this.sql.exec(`SELECT * FROM jobs WHERE job_id = ?`, id).toArray()[0] as unknown as JobRowDo | undefined) ?? null;
  }

  private allJobs(): JobRowDo[] {
    return this.sql.exec(`SELECT * FROM jobs ORDER BY name`).toArray() as unknown as JobRowDo[];
  }

  private stateOf(r: JobRowDo): JobState {
    return {
      id: r.job_id,
      name: r.name,
      enabled: Number(r.enabled) === 1,
      specVersion: Number(r.spec_version),
      pausedReason: r.paused_reason,
      deleted: Number(r.deleted) === 1,
      nextAt: iso(r.next_at),
      lastFireAt: iso(r.last_fire_at),
      lastOutcome: r.last_outcome,
      failures: Number(r.failures),
    };
  }

  private noteTenant(t: JobsTenant | undefined): void {
    if (!t || typeof t.orgId !== "string" || typeof t.projectId !== "string") return;
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('tenant', ?)`, JSON.stringify({ orgId: t.orgId, projectId: t.projectId }));
  }

  private tenant(): JobsTenant | null {
    const v = this.sql.exec(`SELECT v FROM meta WHERE k = 'tenant'`).toArray()[0]?.v;
    return typeof v === "string" ? (JSON.parse(v) as JobsTenant) : null;
  }

  private repo(): JobsRepository | null {
    if (this.repoCache === undefined) this.repoCache = this.env.PLATFORM_DB ? createJobsRepository(createSqlExecutor(this.env.PLATFORM_DB)) : null;
    return this.repoCache;
  }
}
