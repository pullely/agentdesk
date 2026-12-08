import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// agentdesk-agent-jobs JB-3 — the jobs catalog and history in D1 (design §4,
// §9). D1 owns a job's definition (spec, spec_version) and its fires; the
// agent's AgentJobs Durable Object owns timing. The DO and the minute
// sweeper read and write the schedule and the fires; the API (JB-4) writes
// the definition, with spec_version as the If-Match version.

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

export interface JobSecretRow {
  jobId: string;
  name: string;
  vaultRef: string;
  setBy: string;
  setAt: string;
}

const mapSecret = (r: SqlRow): JobSecretRow => ({
  jobId: String(r.job_id),
  name: String(r.name),
  vaultRef: String(r.vault_ref),
  setBy: String(r.set_by),
  setAt: String(r.set_at),
});

export interface NewJob {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  tz: string;
  /** The JSON spec. */
  spec: string;
  hasPrompt: boolean;
  hasStore: boolean;
  createdBy: string;
}

export interface JobChange {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  tz?: string;
  spec?: string;
  hasPrompt?: boolean;
  hasStore?: boolean;
  pausedReason?: string | null;
}

/** Why a change was not made: no such job, a stale If-Match, or a taken name. */
export type JobWriteRefusal = "not_found" | "version" | "name_taken";

/** The metering metric a fire that ran is counted under (design §8). */
export const JOB_FIRES_METRIC = "job_fires";
/** Seconds the http action spent waiting on its targets (design §8, JB-8). */
export const JOB_HTTP_SECONDS_METRIC = "job_http_seconds";

const isUnique = (e: unknown) => /UNIQUE constraint/i.test(String((e as { message?: unknown } | null)?.message ?? ""));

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

export interface JobWebhookRow {
  triggerId: string;
  jobId: string;
  secretRef: string;
  previousRef: string | null;
  rotatedAt: string | null;
  createdAt: string;
}

const mapWebhook = (r: SqlRow): JobWebhookRow => ({
  triggerId: String(r.trigger_id),
  jobId: String(r.job_id),
  secretRef: String(r.secret_vault_ref),
  previousRef: r.previous_ref == null ? null : String(r.previous_ref),
  rotatedAt: r.rotated_at == null ? null : String(r.rotated_at),
  createdAt: String(r.created_at),
});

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

    /**
     * The catalog flag (design §4, JB-9): does this agent have an enabled,
     * live job with a prompt or store trigger? Event sources ask before they
     * call jobs-worker, so agents without such jobs cost nothing.
     */
    async hasEventJobs(orgId: string, projectId: string, kind: "prompt" | "store"): Promise<boolean> {
      const col = kind === "prompt" ? "has_prompt" : "has_store";
      const { rows } = await db.execute(
        `SELECT 1 AS x FROM agent_jobs WHERE org_id = $1 AND project_id = $2 AND ${col} = 1 AND enabled = 1 AND deleted_at IS NULL LIMIT 1`,
        [orgId, projectId],
      );
      return rows.length > 0;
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

    /** A new job, version 1; "name_taken" if the agent has a live job by that name. */
    async createJob(j: NewJob): Promise<JobRow | "name_taken"> {
      try {
        await db.execute(
          `INSERT INTO agent_jobs (id, org_id, project_id, name, description, enabled, tz, spec, spec_version, has_prompt, has_store, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $11, $11)`,
          [j.id, j.orgId, j.projectId, j.name, j.description, j.enabled ? 1 : 0, j.tz, j.spec, j.hasPrompt ? 1 : 0, j.hasStore ? 1 : 0, j.createdBy],
        );
      } catch (e) {
        if (isUnique(e)) return "name_taken";
        throw e;
      }
      return (await this.getJob(j.orgId, j.id))!;
    },

    /**
     * Change a live job and bump spec_version. With `expected` the change is
     * made only at that version (If-Match); a pause or resume is a change too,
     * so the DO hears of it with a newer version.
     */
    async updateJob(orgId: string, jobId: string, expected: number | null, c: JobChange, updatedBy: string): Promise<JobRow | JobWriteRefusal> {
      const sets: string[] = [];
      const params: unknown[] = [jobId, orgId, expected, updatedBy];
      const set = (col: string, v: unknown) => {
        params.push(v);
        sets.push(`${col} = $${params.length}`);
      };
      if (c.name !== undefined) set("name", c.name);
      if (c.description !== undefined) set("description", c.description);
      if (c.enabled !== undefined) set("enabled", c.enabled ? 1 : 0);
      if (c.tz !== undefined) set("tz", c.tz);
      if (c.spec !== undefined) set("spec", c.spec);
      if (c.hasPrompt !== undefined) set("has_prompt", c.hasPrompt ? 1 : 0);
      if (c.hasStore !== undefined) set("has_store", c.hasStore ? 1 : 0);
      if (c.pausedReason !== undefined) set("paused_reason", c.pausedReason);
      let changed: number;
      try {
        const { rows } = await db.execute(
          `UPDATE agent_jobs SET ${[...sets, "spec_version = spec_version + 1", "updated_by = $4", "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')"].join(", ")}
           WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL AND ($3 IS NULL OR spec_version = $3) RETURNING id`,
          params,
        );
        changed = rows.length;
      } catch (e) {
        if (isUnique(e)) return "name_taken";
        throw e;
      }
      const row = await this.getJob(orgId, jobId);
      if (!row || row.deletedAt) return "not_found";
      return changed ? row : "version";
    },

    /** Soft-delete: hidden at once, with a newer version for the DO's tombstone. */
    async deleteJob(orgId: string, jobId: string, expected: number | null, deletedBy: string): Promise<JobRow | JobWriteRefusal> {
      const { rows } = await db.execute(
        `UPDATE agent_jobs SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), enabled = 0, next_at = NULL, spec_version = spec_version + 1, updated_by = $4, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL AND ($3 IS NULL OR spec_version = $3) RETURNING id`,
        [jobId, orgId, expected, deletedBy],
      );
      const row = await this.getJob(orgId, jobId);
      if (!row || (row.deletedAt && !rows.length)) return "not_found";
      return rows.length ? row : "version";
    },

    /** An agent's live jobs (limit.jobs_per_agent). */
    async countJobs(orgId: string, projectId: string): Promise<number> {
      const { rows } = await db.execute(`SELECT COUNT(*) AS n FROM agent_jobs WHERE org_id = $1 AND project_id = $2 AND deleted_at IS NULL`, [orgId, projectId]);
      return Number(rows[0]?.n ?? 0);
    },

    // ── inbound webhooks (JB-10, design §2.3) ──────────────────────

    /** A webhook trigger's signing secrets: the vault entries, never the values. */
    async getWebhook(triggerId: string): Promise<JobWebhookRow | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_job_webhooks WHERE trigger_id = $1`, [triggerId]);
      return rows[0] ? mapWebhook(rows[0]) : null;
    },

    async listWebhooks(jobId: string): Promise<JobWebhookRow[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_job_webhooks WHERE job_id = $1 ORDER BY created_at`, [jobId]);
      return rows.map(mapWebhook);
    },

    /** A new webhook trigger's secret; false if the trigger already has one. */
    async createWebhook(jobId: string, triggerId: string, vaultRef: string): Promise<boolean> {
      const { rows } = await db.execute(
        `INSERT INTO agent_job_webhooks (trigger_id, job_id, secret_vault_ref) VALUES ($1, $2, $3) ON CONFLICT (trigger_id) DO NOTHING RETURNING trigger_id`,
        [triggerId, jobId, vaultRef],
      );
      return rows.length > 0;
    },

    /**
     * Rotate: the new secret becomes current and the current one keeps
     * working for 24 hours (previous_ref, rotated_at). Returns the entry the
     * rotation retires (an older previous one), to remove from the vault.
     */
    async rotateWebhook(triggerId: string, vaultRef: string, at: string): Promise<{ retiredRef: string | null } | null> {
      const cur = await this.getWebhook(triggerId);
      if (!cur) return null;
      await db.execute(`UPDATE agent_job_webhooks SET previous_ref = secret_vault_ref, secret_vault_ref = $2, rotated_at = $3 WHERE trigger_id = $1`, [triggerId, vaultRef, at]);
      return { retiredRef: cur.previousRef };
    },

    /** Forget a webhook trigger; returns its vault entries, to remove. */
    async deleteWebhook(triggerId: string): Promise<string[]> {
      const cur = await this.getWebhook(triggerId);
      if (!cur) return [];
      await db.execute(`DELETE FROM agent_job_webhooks WHERE trigger_id = $1`, [triggerId]);
      return [cur.secretRef, ...(cur.previousRef ? [cur.previousRef] : [])];
    },

    /** A job's secrets: names and who set them; the values stay in the vault. */
    async listSecrets(jobId: string): Promise<JobSecretRow[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_job_secrets WHERE job_id = $1 ORDER BY name`, [jobId]);
      return rows.map(mapSecret);
    },

    /** Name a secret's vault entry; returns the entry it replaced, to remove. */
    async putSecret(jobId: string, name: string, vaultRef: string, setBy: string): Promise<{ previousRef: string | null }> {
      const { rows } = await db.execute(`SELECT vault_ref FROM agent_job_secrets WHERE job_id = $1 AND name = $2`, [jobId, name]);
      await db.execute(
        `INSERT INTO agent_job_secrets (job_id, name, vault_ref, set_by, set_at) VALUES ($1, $2, $3, $4, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT (job_id, name) DO UPDATE SET vault_ref = excluded.vault_ref, set_by = excluded.set_by, set_at = excluded.set_at`,
        [jobId, name, vaultRef, setBy],
      );
      return { previousRef: rows[0] ? String(rows[0].vault_ref) : null };
    },

    /** Forget a secret; returns its vault entry to remove, or null if there was none. */
    async removeSecret(jobId: string, name: string): Promise<string | null> {
      const { rows } = await db.execute(`DELETE FROM agent_job_secrets WHERE job_id = $1 AND name = $2 RETURNING vault_ref`, [jobId, name]);
      return rows[0] ? String(rows[0].vault_ref) : null;
    },

    /** The org's fires that ran since `since` (limit.job_fires_monthly), from metering. */
    async firesSince(orgId: string, since: string): Promise<number> {
      const { rows } = await db.execute(
        `SELECT COALESCE(SUM(quantity), 0) AS n FROM metering_usage_records WHERE org_id = $1 AND metric = $2 AND recorded_at >= $3`,
        [orgId, JOB_FIRES_METRIC, since],
      );
      return Number(rows[0]?.n ?? 0);
    },

    /** The agent's (project's) name, for {{agent.name}} (JB-5). */
    async agentName(orgId: string, projectId: string): Promise<string | null> {
      const { rows } = await db.execute(`SELECT name FROM projects_projects WHERE id = $1 AND org_id = $2`, [projectId, orgId]);
      return rows[0] ? String(rows[0].name) : null;
    },

    /**
     * An organization-scope setting's raw value (config_settings), such as
     * the jobs host allow-list (JB-5). Null when unset.
     */
    async orgSetting(orgId: string, key: string): Promise<string | null> {
      const { rows } = await db.execute(
        `SELECT value FROM config_settings WHERE org_id = $1 AND scope_kind = 'organization' AND key = $2 LIMIT 1`,
        [orgId, key],
      );
      return rows[0] ? String(rows[0].value) : null;
    },

    /** A fire that will be retried: its attempt so far and the last error, still running (JB-5). */
    async noteAttempt(fireId: string, attempt: number, v: { httpStatus?: number | null; error?: string | null }): Promise<void> {
      await db.execute(`UPDATE agent_job_fires SET attempt = $2, http_status = $3, error = $4 WHERE id = $1`, [fireId, attempt, v.httpStatus ?? null, v.error ?? null]);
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
