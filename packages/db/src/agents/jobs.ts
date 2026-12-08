import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// agentdesk-agent-jobs JB-3 — the jobs catalog and history in D1 (design §4,
// §9). D1 owns a job's definition (spec, spec_version) and its fires; the
// agent's AgentJobs Durable Object owns timing. This file is what the DO and
// the minute sweeper read and write; JB-4 adds the API's side.

/** Fire history kept per job: 30 days, or the newest 1,000. */
export const FIRES_KEEP_MS = 30 * 24 * 3600 * 1000;
export const FIRES_KEEP_PER_JOB = 1000;

export interface JobRow {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  tz: string;
  /** The JSON spec as stored. */
  spec: string;
  specVersion: number;
  nextAt: string | null;
  lastFireAt: string | null;
  lastOutcome: string | null;
  pausedReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface FireRow {
  id: string;
  orgId: string;
  projectId: string;
  jobId: string;
  reason: string;
  slot: string;
  labels: string[];
  events: unknown[];
  dryRun: boolean;
  outcome: string;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  httpStatus: number | null;
  durationMs: number | null;
  responseExcerpt: string | null;
  captured: Record<string, unknown> | null;
  runId: string | null;
  error: string | null;
  by: string | null;
}

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

export const mapJob = (r: SqlRow): JobRow => ({
  id: String(r.id),
  orgId: String(r.org_id),
  projectId: String(r.project_id),
  name: String(r.name),
  description: s(r.description),
  enabled: Number(r.enabled) === 1,
  tz: String(r.tz),
  spec: String(r.spec),
  specVersion: Number(r.spec_version),
  nextAt: s(r.next_at),
  lastFireAt: s(r.last_fire_at),
  lastOutcome: s(r.last_outcome),
  pausedReason: s(r.paused_reason),
  createdBy: String(r.created_by),
  createdAt: String(r.created_at),
  updatedBy: String(r.updated_by),
  updatedAt: String(r.updated_at),
  deletedAt: s(r.deleted_at),
});

export const mapFire = (r: SqlRow): FireRow => ({
  id: String(r.id),
  orgId: String(r.org_id),
  projectId: String(r.project_id),
  jobId: String(r.job_id),
  reason: String(r.reason),
  slot: String(r.slot),
  labels: parseJson<string[]>(r.labels, []),
  events: parseJson<unknown[]>(r.events, []),
  dryRun: Number(r.dry_run) === 1,
  outcome: String(r.outcome),
  attempt: Number(r.attempt),
  startedAt: String(r.started_at),
  endedAt: s(r.ended_at),
  httpStatus: n(r.http_status),
  durationMs: n(r.duration_ms),
  responseExcerpt: s(r.response_excerpt),
  captured: parseJson<Record<string, unknown> | null>(r.captured, null),
  runId: s(r.run_id),
  error: s(r.error),
  by: s(r.by),
});

export interface NewFire {
  id: string;
  orgId: string;
  projectId: string;
  jobId: string;
  reason: string;
  slot: string;
  labels: string[];
  events: unknown[];
  dryRun: boolean;
  outcome: string;
  attempt?: number;
  startedAt: string;
  endedAt?: string | null;
  error?: string | null;
  by?: string | null;
}

export interface FireResult {
  outcome: string;
  endedAt: string;
  httpStatus?: number | null;
  durationMs?: number | null;
  responseExcerpt?: string | null;
  captured?: Record<string, unknown> | null;
  runId?: string | null;
  error?: string | null;
  attempt?: number;
}

export function createJobsRepository(db: SqlExecutor) {
  return {
    async getJob(orgId: string, jobId: string): Promise<JobRow | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_jobs WHERE id = $1 AND org_id = $2`, [jobId, orgId]);
      return rows[0] ? mapJob(rows[0]) : null;
    },

    /** An agent's live jobs (not deleted), by name. */
    async listJobs(orgId: string, projectId: string): Promise<JobRow[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_jobs WHERE org_id = $1 AND project_id = $2 AND deleted_at IS NULL ORDER BY name`, [orgId, projectId]);
      return rows.map(mapJob);
    },

    /**
     * The sweeper's query: agents with an enabled job whose next_at is before
     * `before` (the DO's alarm looks lost), at most `limit` agents.
     */
    async overdueAgents(before: string, limit = 100): Promise<Array<{ orgId: string; projectId: string }>> {
      const { rows } = await db.execute(
        `SELECT DISTINCT org_id, project_id FROM agent_jobs
         WHERE enabled = 1 AND deleted_at IS NULL AND paused_reason IS NULL AND next_at IS NOT NULL AND next_at < $1
         LIMIT $2`,
        [before, limit],
      );
      return rows.map((r) => ({ orgId: String(r.org_id), projectId: String(r.project_id) }));
    },

    /** The DO copies its view back for display (design §4). */
    async setSchedule(jobId: string, v: { nextAt: string | null; lastFireAt?: string | null; lastOutcome?: string | null }): Promise<void> {
      const sets = ["next_at = $2"];
      const params: unknown[] = [jobId, v.nextAt];
      if (v.lastFireAt !== undefined) {
        params.push(v.lastFireAt);
        sets.push(`last_fire_at = $${params.length}`);
      }
      if (v.lastOutcome !== undefined) {
        params.push(v.lastOutcome);
        sets.push(`last_outcome = $${params.length}`);
      }
      await db.execute(`UPDATE agent_jobs SET ${sets.join(", ")} WHERE id = $1`, params);
    },

    async insertFire(f: NewFire): Promise<void> {
      await db.execute(
        `INSERT INTO agent_job_fires (id, org_id, project_id, job_id, reason, slot, labels, events, dry_run, outcome, attempt, started_at, ended_at, error, by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          f.id,
          f.orgId,
          f.projectId,
          f.jobId,
          f.reason,
          f.slot,
          JSON.stringify(f.labels),
          JSON.stringify(f.events),
          f.dryRun ? 1 : 0,
          f.outcome,
          f.attempt ?? 1,
          f.startedAt,
          f.endedAt ?? null,
          f.error ?? null,
          f.by ?? null,
        ],
      );
    },

    async finishFire(fireId: string, r: FireResult): Promise<void> {
      await db.execute(
        `UPDATE agent_job_fires SET outcome = $2, ended_at = $3, http_status = $4, duration_ms = $5, response_excerpt = $6, captured = $7, run_id = $8, error = $9, attempt = COALESCE($10, attempt)
         WHERE id = $1`,
        [
          fireId,
          r.outcome,
          r.endedAt,
          r.httpStatus ?? null,
          r.durationMs ?? null,
          r.responseExcerpt ?? null,
          r.captured ? JSON.stringify(r.captured) : null,
          r.runId ?? null,
          r.error ?? null,
          r.attempt ?? null,
        ],
      );
    },

    async getFire(orgId: string, fireId: string): Promise<FireRow | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_job_fires WHERE id = $1 AND org_id = $2`, [fireId, orgId]);
      return rows[0] ? mapFire(rows[0]) : null;
    },

    /** A job's fires, newest first. */
    async listFires(orgId: string, jobId: string, opts: { limit?: number; before?: string } = {}): Promise<FireRow[]> {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
      const { rows } = await db.execute(
        `SELECT * FROM agent_job_fires WHERE org_id = $1 AND job_id = $2 AND ($3 IS NULL OR started_at < $3) ORDER BY started_at DESC, id DESC LIMIT $4`,
        [orgId, jobId, opts.before ?? null, limit],
      );
      return rows.map(mapFire);
    },

    /** Was there an earlier fire of this job since `since` (fire.first_today)? */
    async firedSince(jobId: string, since: string, exceptFireId: string): Promise<boolean> {
      const { rows } = await db.execute(
        `SELECT 1 AS x FROM agent_job_fires WHERE job_id = $1 AND started_at >= $2 AND id <> $3 AND outcome NOT IN ('skipped_overlap', 'skipped_quota', 'skipped_paused') LIMIT 1`,
        [jobId, since, exceptFireId],
      );
      return rows.length > 0;
    },

    /** History retention for one job: older than 30 days, or past the newest 1,000. */
    async pruneFires(jobId: string, now = Date.now()): Promise<void> {
      await db.execute(`DELETE FROM agent_job_fires WHERE job_id = $1 AND started_at < $2`, [jobId, new Date(now - FIRES_KEEP_MS).toISOString()]);
      await db.execute(
        `DELETE FROM agent_job_fires WHERE job_id = $1 AND id NOT IN (SELECT id FROM agent_job_fires WHERE job_id = $1 ORDER BY started_at DESC, id DESC LIMIT $2)`,
        [jobId, FIRES_KEEP_PER_JOB],
      );
    },
  };
}

export type JobsRepository = ReturnType<typeof createJobsRepository>;
