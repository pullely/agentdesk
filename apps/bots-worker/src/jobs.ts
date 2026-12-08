import {
  checkJobName,
  checkMinInterval,
  checkSecretName,
  checkTimeZone,
  fireVars,
  JobSpecError,
  nextFires,
  parseJobSpec,
  renderHttpRequest,
  secretPlaceholder,
  specSecretRefs,
  TemplateError,
  type JobsLimits,
  type SyncedJob,
} from "@saas/agent-core/jobs";
import { JOB_ENTITLEMENTS, type JobSpec, type JobTrigger } from "@saas/contracts/jobs";
import { createJobsRepository, type FireRow, type JobRow, type JobSecretRow, type JobWriteRefusal } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import { actorUuid, fail, invalid, list, notFound, ok, toPublicId, parsePublicId, unavailable, type Actor } from "@saas/worker-kit";
import { expectedVersion, limitOf } from "./datastore.js";
import type { Env } from "./env.js";

// agentdesk-agent-jobs JB-4: an agent's jobs for people — the REST routes the
// console, the SDK and API keys use (design §8, §10). The definition lives in
// D1 (agent_jobs, spec_version as the If-Match version); after every change
// the agent's AgentJobs DO on jobs-worker hears of it (/internal/jobs/sync),
// with the plan's monthly fire limit. Reading is run.read; changing, running
// and setting secrets is bot.config.write. A viewer sees jobs and history
// without request bodies, header values or responses. Secrets are write-only
// and go to jobs-worker, which seals them in the vault.
//
// JB-10: a webhook trigger's signing secret is minted by jobs-worker when
// the job is saved with it, and returned once, in that save's answer
// (`webhooks: [{trigger, url, secret}]`); `…/triggers/{jt}:rotate` returns a
// new one, the old one working 24 hours more.

const P = "^/v1/organizations/([^/]+)/projects/([^/]+)/jobs";
const JOBS = new RegExp(`${P}$`);
const PREVIEW_NEW = new RegExp(`${P}:preview$`);
const JOB = new RegExp(`${P}/([^/:]+)$`);
const JOB_OP = new RegExp(`${P}/([^/:]+):(run|pause|resume|preview)$`);
const SECRET = new RegExp(`${P}/([^/:]+)/secrets/([^/]+)$`);
const FIRES = new RegExp(`${P}/([^/:]+)/fires$`);
const ROTATE = new RegExp(`${P}/([^/:]+)/triggers/(jt_[A-Za-z0-9]{6,32}):rotate$`);

type Gate = (m: RegExpMatchArray, action: string) => Promise<{ orgId: string; projectId: string; project: { name: string } } | null>;
type Audit = (orgId: string, type: string, projectId: string, payload: Record<string, unknown>) => Promise<unknown>;
type Route = [string, RegExp, (m: RegExpMatchArray) => Promise<Response>];

// ── limits (design §8): billing entitlements, cached 60 s per isolate ──

export interface JobLimits {
  jobsPerAgent: number | null;
  minIntervalMinutes: number | null;
  firesMonthly: number | null;
  agentRuns: boolean;
}

/** The free plan's: what applies when billing cannot say. */
export const FREE_JOB_LIMITS: JobLimits = { jobsPerAgent: 3, minIntervalMinutes: 60, firesMonthly: 1000, agentRuns: false };
const CACHE_MS = 60_000;
const limitCache = new Map<string, { limits: JobLimits; at: number }>();

/** Test seam: forget cached limits. */
export function clearJobCaches(): void {
  limitCache.clear();
}

export async function jobLimits(env: Env, publicOrgId: string): Promise<JobLimits> {
  const hit = limitCache.get(publicOrgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.limits;
  if (!env.BILLING_WORKER) return FREE_JOB_LIMITS;
  try {
    const [jobs, gap, fires, runs] = await Promise.all([
      limitOf(env, publicOrgId, JOB_ENTITLEMENTS.jobsPerAgent),
      limitOf(env, publicOrgId, JOB_ENTITLEMENTS.minIntervalMinutes),
      limitOf(env, publicOrgId, JOB_ENTITLEMENTS.firesMonthly),
      limitOf(env, publicOrgId, JOB_ENTITLEMENTS.agentRuns),
    ]);
    const limits: JobLimits = {
      jobsPerAgent: jobs === undefined ? FREE_JOB_LIMITS.jobsPerAgent : jobs,
      minIntervalMinutes: gap === undefined ? FREE_JOB_LIMITS.minIntervalMinutes : gap,
      firesMonthly: fires === undefined ? FREE_JOB_LIMITS.firesMonthly : fires,
      // A boolean entitlement: disabled reads as 0, enabled as null (no limit).
      agentRuns: runs === undefined ? FREE_JOB_LIMITS.agentRuns : runs !== 0,
    };
    limitCache.set(publicOrgId, { limits, at: Date.now() });
    return limits;
  } catch (e) {
    console.error("bots-worker: billing unreachable, using the free plan's job limits", (e as Error).message);
    return FREE_JOB_LIMITS;
  }
}

// ── shapes ──

export const jobPublicId = (id: string) => toPublicId("job", id);
const HIDDEN = "‹hidden›";

/** What a viewer may see of a spec: no bodies, header values, prompts or texts. */
export function viewerSpec(spec: JobSpec): JobSpec {
  const a = spec.action;
  if (a.kind === "http") {
    const headers = Object.fromEntries(Object.keys(a.headers).map((k) => [k, HIDDEN]));
    const shown = { ...a, headers };
    delete shown.body;
    return { ...spec, action: shown };
  }
  if (a.kind === "relay") {
    const shown = { ...a };
    delete shown.text;
    return { ...spec, action: shown };
  }
  return { ...spec, action: { ...a, prompt: HIDDEN } };
}

export function publicJob(r: JobRow, secrets: JobSecretRow[], canWrite: boolean) {
  const spec = JSON.parse(r.spec) as JobSpec;
  return {
    id: jobPublicId(r.id),
    projectId: toPublicId("prj", r.projectId),
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    tz: r.tz,
    spec: canWrite ? spec : viewerSpec(spec),
    specVersion: r.specVersion,
    // A viewer sees which secrets exist, not who set them or when (JB-6).
    secrets: secrets.map((s) => (canWrite ? { name: s.name, setBy: s.setBy, setAt: s.setAt } : { name: s.name })),
    nextAt: r.nextAt,
    lastFireAt: r.lastFireAt,
    lastOutcome: r.lastOutcome,
    pausedReason: r.pausedReason,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    updatedBy: r.updatedBy,
    updatedAt: r.updatedAt,
  };
}

export function publicFire(f: FireRow, canWrite: boolean) {
  return {
    id: toPublicId("jf", f.id),
    jobId: jobPublicId(f.jobId),
    reason: f.reason,
    slot: f.slot,
    labels: f.labels,
    events: canWrite ? f.events : [],
    dryRun: f.dryRun,
    outcome: f.outcome,
    attempt: f.attempt,
    startedAt: f.startedAt,
    endedAt: f.endedAt,
    httpStatus: f.httpStatus,
    durationMs: f.durationMs,
    responseExcerpt: canWrite ? f.responseExcerpt : null,
    captured: canWrite ? f.captured : null,
    runId: f.runId ? toPublicId("run", f.runId) : null,
    error: f.error,
    by: f.by,
  };
}

const withEtag = (res: Response, version: number) => {
  res.headers.set("etag", `"${version}"`);
  return res;
};

const newTriggerId = () => `jt_${crypto.randomUUID().replace(/-/g, "")}`;

/** Every trigger gets a jt_ id when saved; ones that have one keep it. */
function withTriggerIds(triggers: unknown): unknown {
  if (!Array.isArray(triggers)) return triggers;
  return triggers.map((t) => (t && typeof t === "object" && !Array.isArray(t) && typeof (t as { id?: unknown }).id !== "string" ? { ...t, id: newTriggerId() } : t));
}

const has = (spec: JobSpec, kind: JobTrigger["kind"]) => spec.triggers.some((t) => t.kind === kind);

async function readBody<T>(request: Request): Promise<T | null> {
  try {
    const b = (await request.json()) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as T) : null;
  } catch {
    return null;
  }
}

interface JobBody {
  name?: unknown;
  description?: unknown;
  enabled?: unknown;
  tz?: unknown;
  triggers?: unknown;
  action?: unknown;
  policy?: unknown;
  params?: unknown;
}

export function jobsRoutes(env: Env, db: SqlExecutor, actor: Actor, request: Request, requestId: string, gate: Gate, audit: Audit): Route[] {
  const repo = createJobsRepository(db);
  const by = `user:${actor.subjectId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120) || "unknown"}`;
  // created_by / updated_by: the person's internal id (the "by" form for one that is not one).
  const writer = actorUuid(actor) ?? by;

  /** One call to a jobs-worker door, answered in the platform's envelope. */
  const jobsCall = async (door: string, body: Record<string, unknown>): Promise<{ data: unknown } | Response> => {
    if (!env.JOBS_WORKER) return unavailable(requestId);
    const res = await env.JOBS_WORKER.fetch(`https://jobs.internal/internal/jobs/${door}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify(body),
    });
    const out = (await res.json().catch(() => null)) as { data?: unknown; error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
    if (res.ok && out && "data" in out) return { data: out.data };
    const e = out?.error;
    return fail(e?.code ?? "internal_error", e?.message ?? "jobs-worker could not answer", res.status >= 400 ? res.status : 502, requestId, e?.details);
  };

  /**
   * After every change: next_at in D1 first (so the sweeper finds a job whose
   * DO never heard of it), then the DO with the plan's fire limit.
   */
  const sync = async (row: JobRow, limits: JobLimits): Promise<void> => {
    const spec = JSON.parse(row.spec) as JobSpec;
    const live = row.enabled && !row.pausedReason && !row.deletedAt;
    const next = live ? (nextFires(spec.triggers, row.tz, Date.now(), 1)[0]?.at ?? null) : null;
    await repo.setSchedule(row.id, { nextAt: next });
    const job: SyncedJob = {
      id: row.id,
      name: row.name,
      tz: row.tz,
      enabled: row.enabled,
      pausedReason: row.pausedReason,
      spec,
      specVersion: row.specVersion,
      ...(row.deletedAt ? { deleted: true } : {}),
    };
    const r = await jobsCall("sync", { orgId: row.orgId, projectId: row.projectId, job, limits: doLimits(limits) });
    if (r instanceof Response) console.error("bots-worker: job sync failed; the sweeper will retry", r.status);
  };
  const doLimits = (l: JobLimits): JobsLimits => ({ firesMonthly: l.firesMonthly, agentRuns: l.agentRuns });

  /**
   * A job's webhook secrets in line with its triggers (JB-10): new triggers'
   * secrets come back this once. A failure leaves the job saved: the next
   * save, or a rotate, mints what is missing.
   */
  const syncWebhooks = async (row: JobRow): Promise<Array<{ trigger: string; url: string; secret: string | null }> | { error: string }> => {
    const r = await jobsCall("webhooks", { orgId: row.orgId, projectId: row.projectId, jobId: row.id });
    if (r instanceof Response) {
      const e = (await r.json().catch(() => null)) as { error?: { message?: string } } | null;
      return { error: e?.error?.message ?? "the webhook secrets could not be made; save the job again or rotate the trigger" };
    }
    return (r.data as { webhooks?: Array<{ trigger: string; url: string; secret: string | null }> }).webhooks ?? [];
  };
  const withWebhooks = (body: Record<string, unknown>, hooks: Awaited<ReturnType<typeof syncWebhooks>> | null) =>
    hooks === null ? body : "error" in hooks ? { ...body, webhooksError: hooks.error } : hooks.length ? { ...body, webhooks: hooks } : body;

  /** A job route's gate and live job, or null (answered 404). */
  const target = async (m: RegExpMatchArray, action: string) => {
    const jobId = parsePublicId(m[3], "job");
    if (!jobId) return null;
    const g = await gate(m, action);
    if (!g) return null;
    const row = await repo.getJob(g.orgId, jobId);
    if (!row || row.projectId !== g.projectId || row.deletedAt) return null;
    return { g, row };
  };

  const canWrite = async (m: RegExpMatchArray) => (await gate(m, "bot.config.write")) !== null;

  const refused = (r: JobWriteRefusal, current?: number): Response => {
    if (r === "version") return fail("precondition_failed", "The job changed since you read it; read it again and retry.", 412, requestId, current ? { specVersion: current } : undefined);
    if (r === "name_taken") return fail("conflict", "This agent already has a job by that name.", 409, requestId);
    return notFound(requestId, "Job not found");
  };

  /** Validate a full spec from a body, the plan's limits included. A Response if refused. */
  const specFrom = (input: { triggers: unknown; action: unknown; policy: unknown; params: unknown }, tz: string, limits: JobLimits): JobSpec | Response => {
    let spec: JobSpec;
    try {
      spec = parseJobSpec({ triggers: withTriggerIds(input.triggers), action: input.action, ...(input.policy !== undefined ? { policy: input.policy } : {}), ...(input.params !== undefined ? { params: input.params } : {}) });
      checkMinInterval(spec, tz, limits.minIntervalMinutes);
    } catch (e) {
      if (e instanceof JobSpecError) return invalid(requestId, { [e.path || "spec"]: [e.message] });
      throw e;
    }
    if (spec.action.kind === "agent" && !limits.agentRuns) {
      return fail("quota_exceeded", "This plan does not include jobs that run the agent (limit.job_agent_runs).", 403, requestId, { limit: JOB_ENTITLEMENTS.agentRuns, value: false });
    }
    return spec;
  };

  const field = <T>(fn: () => T, path: string): T | Response => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof JobSpecError) return invalid(requestId, { [path]: [e.message] });
      throw e;
    }
  };

  const description = (v: unknown): string | null | Response => {
    if (v === undefined || v === null) return null;
    const s = String(v);
    return s.length > 500 ? invalid(requestId, { description: ["at most 500 characters"] }) : s;
  };

  /** The preview of a spec: the next five times and the request a sample fire sends. */
  const preview = (spec: JobSpec, tz: string, ids: { jobId: string; name: string; orgPublic: string; agentPublic: string; agentName: string }, params: Record<string, unknown>, showRequest: boolean) => {
    const now = Date.now();
    const next = nextFires(spec.triggers, tz, now, 5);
    const refs = specSecretRefs(spec);
    let request: ReturnType<typeof renderHttpRequest> | null = null;
    let error: string | null = null;
    if (showRequest && spec.action.kind === "http") {
      const at = next[0] ? Date.parse(next[0].at) : now;
      const vars = fireVars({
        job: { id: ids.jobId, name: ids.name },
        agent: { id: ids.agentPublic, name: ids.agentName },
        orgId: ids.orgPublic,
        tz,
        fire: { id: "jf_preview", reason: next[0] ? "cron" : "manual", at, slot: next[0] ? `cron:${next[0].at.slice(0, 16)}Z` : "manual:preview", labels: next[0]?.labels ?? [] },
        params: { ...spec.params, ...params },
        dryRun: spec.policy.dry_run,
        secrets: Object.fromEntries(refs.map((n) => [n, secretPlaceholder(n)])),
      });
      try {
        request = renderHttpRequest(spec.action, vars);
      } catch (e) {
        if (!(e instanceof TemplateError)) throw e;
        error = e.message;
      }
    }
    return { tz, next, request, secrets: refs, ...(error ? { error } : {}) };
  };

  return [
    [
      "GET",
      JOBS,
      async (m) => {
        const g = await gate(m, "run.read");
        if (!g) return notFound(requestId);
        const write = await canWrite(m);
        const rows = await repo.listJobs(g.orgId, g.projectId);
        const data = await Promise.all(rows.map(async (r) => publicJob(r, await repo.listSecrets(r.id), write)));
        const l = await jobLimits(env, m[1]!);
        return Response.json({ data, meta: { requestId, cursor: null, canWrite: write, limits: l } });
      },
    ],
    [
      "POST",
      JOBS,
      async (m) => {
        const body = await readBody<JobBody>(request);
        if (!body) return invalid(requestId, { body: ["a JSON object: name, triggers, action, and optionally description, enabled, tz, policy, params"] });
        const name = field(() => checkJobName(body.name), "name");
        if (name instanceof Response) return name;
        const tz = field(() => checkTimeZone(body.tz ?? "UTC"), "tz");
        if (tz instanceof Response) return tz;
        const desc = description(body.description);
        if (desc instanceof Response) return desc;
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") return invalid(requestId, { enabled: ["true or false"] });
        const g = await gate(m, "bot.config.write");
        if (!g) return notFound(requestId);
        const limits = await jobLimits(env, m[1]!);
        const spec = specFrom({ triggers: body.triggers, action: body.action, policy: body.policy, params: body.params }, tz, limits);
        if (spec instanceof Response) return spec;
        if (limits.jobsPerAgent !== null && (await repo.countJobs(g.orgId, g.projectId)) >= limits.jobsPerAgent) {
          return fail("quota_exceeded", `This agent has its plan's ${limits.jobsPerAgent} jobs (limit.jobs_per_agent).`, 403, requestId, {
            limit: JOB_ENTITLEMENTS.jobsPerAgent,
            value: limits.jobsPerAgent,
          });
        }
        const row = await repo.createJob({
          id: crypto.randomUUID(),
          orgId: g.orgId,
          projectId: g.projectId,
          name,
          description: desc,
          enabled: body.enabled !== false,
          tz,
          spec: JSON.stringify(spec),
          hasPrompt: has(spec, "prompt"),
          hasStore: has(spec, "store"),
          createdBy: writer,
        });
        if (row === "name_taken") return refused(row);
        await sync(row, limits);
        const hooks = has(spec, "webhook") ? await syncWebhooks(row) : null;
        await audit(g.orgId, "job.created", g.projectId, { job: jobPublicId(row.id), name, action: spec.action.kind, triggers: spec.triggers.map((t) => t.kind) });
        const fresh = (await repo.getJob(g.orgId, row.id)) ?? row;
        return withEtag(ok(withWebhooks(publicJob(fresh, [], true), hooks), requestId, 201), fresh.specVersion);
      },
    ],
    [
      "POST",
      PREVIEW_NEW,
      async (m) => {
        const body = await readBody<JobBody>(request);
        if (!body) return invalid(requestId, { body: ["a JSON object: triggers, action, and optionally tz, policy, params"] });
        const tz = field(() => checkTimeZone(body.tz ?? "UTC"), "tz");
        if (tz instanceof Response) return tz;
        const g = await gate(m, "bot.config.write");
        if (!g) return notFound(requestId);
        const limits = await jobLimits(env, m[1]!);
        const spec = specFrom({ triggers: body.triggers, action: body.action, policy: body.policy, params: body.params }, tz, limits);
        if (spec instanceof Response) return spec;
        const name = typeof body.name === "string" ? body.name : "new-job";
        return ok(preview(spec, tz, { jobId: "job_preview", name, orgPublic: m[1]!, agentPublic: m[2]!, agentName: g.project.name }, {}, true), requestId);
      },
    ],
    [
      "GET",
      JOB,
      async (m) => {
        const t = await target(m, "run.read");
        if (!t) return notFound(requestId, "Job not found");
        const write = await canWrite(m);
        return withEtag(ok(publicJob(t.row, await repo.listSecrets(t.row.id), write), requestId), t.row.specVersion);
      },
    ],
    [
      "PATCH",
      JOB,
      async (m) => {
        const expected = expectedVersion(request);
        if (expected === "bad" || expected === 0) return invalid(requestId, { "if-match": ["the job's specVersion, from its ETag"] });
        const body = await readBody<JobBody>(request);
        if (!body || Object.keys(body).length === 0) return invalid(requestId, { body: ["one or more of name, description, enabled, tz, triggers, action, policy, params"] });
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const cur = JSON.parse(t.row.spec) as JobSpec;
        const name = body.name === undefined ? undefined : field(() => checkJobName(body.name), "name");
        if (name instanceof Response) return name;
        const tz = body.tz === undefined ? t.row.tz : field(() => checkTimeZone(body.tz), "tz");
        if (tz instanceof Response) return tz;
        const desc = body.description === undefined ? undefined : description(body.description);
        if (desc instanceof Response) return desc;
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") return invalid(requestId, { enabled: ["true or false"] });
        const limits = await jobLimits(env, m[1]!);
        const specChanged = ["triggers", "action", "policy", "params", "tz"].some((k) => k in body);
        let spec: JobSpec = cur;
        if (specChanged) {
          const s = specFrom(
            { triggers: body.triggers ?? cur.triggers, action: body.action ?? cur.action, policy: body.policy ?? cur.policy, params: body.params ?? cur.params },
            tz,
            limits,
          );
          if (s instanceof Response) return s;
          spec = s;
        }
        const row = await repo.updateJob(
          t.g.orgId,
          t.row.id,
          expected,
          {
            ...(name !== undefined ? { name } : {}),
            ...(desc !== undefined ? { description: desc } : {}),
            ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
            ...(body.tz !== undefined ? { tz } : {}),
            ...(specChanged ? { spec: JSON.stringify(spec), hasPrompt: has(spec, "prompt"), hasStore: has(spec, "store") } : {}),
          },
          writer,
        );
        if (typeof row === "string") return refused(row, t.row.specVersion);
        await sync(row, limits);
        const hooks = specChanged && (has(cur, "webhook") || has(spec, "webhook")) ? await syncWebhooks(row) : null;
        await audit(t.g.orgId, "job.updated", t.g.projectId, { job: jobPublicId(row.id), fields: Object.keys(body).sort(), specVersion: row.specVersion });
        const fresh = (await repo.getJob(t.g.orgId, row.id)) ?? row;
        return withEtag(ok(withWebhooks(publicJob(fresh, await repo.listSecrets(row.id), true), hooks), requestId), fresh.specVersion);
      },
    ],
    [
      "DELETE",
      JOB,
      async (m) => {
        const expected = expectedVersion(request);
        if (expected === "bad" || expected === 0) return invalid(requestId, { "if-match": ["the job's specVersion, from its ETag"] });
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const row = await repo.deleteJob(t.g.orgId, t.row.id, expected, writer);
        if (typeof row === "string") return refused(row, t.row.specVersion);
        await sync(row, await jobLimits(env, m[1]!));
        // Its secrets leave the vault with it (best-effort; the rows go with them).
        for (const s of await repo.listSecrets(row.id)) {
          await jobsCall("secret", { orgId: t.g.orgId, projectId: t.g.projectId, jobId: row.id, name: s.name, value: null, by });
        }
        // And its webhook secrets (JB-10).
        if (has(JSON.parse(t.row.spec) as JobSpec, "webhook")) await syncWebhooks(row);
        await audit(t.g.orgId, "job.deleted", t.g.projectId, { job: jobPublicId(row.id), name: row.name });
        return ok({ id: jobPublicId(row.id), deleted: true }, requestId);
      },
    ],
    [
      "POST",
      JOB_OP,
      async (m) => {
        const op = m[4] as "run" | "pause" | "resume" | "preview";
        if (op === "preview") {
          const t = await target(m, "run.read");
          if (!t) return notFound(requestId, "Job not found");
          const body = (await readBody<{ params?: unknown }>(request)) ?? {};
          const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? (body.params as Record<string, unknown>) : {};
          const write = await canWrite(m);
          const spec = JSON.parse(t.row.spec) as JobSpec;
          return ok(
            preview(spec, t.row.tz, { jobId: jobPublicId(t.row.id), name: t.row.name, orgPublic: m[1]!, agentPublic: m[2]!, agentName: t.g.project.name }, params, write),
            requestId,
          );
        }
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const limits = await jobLimits(env, m[1]!);
        if (op === "run") {
          const body = (await readBody<{ params?: unknown; dry_run?: unknown }>(request)) ?? {};
          if (body.params !== undefined && (!body.params || typeof body.params !== "object" || Array.isArray(body.params))) return invalid(requestId, { params: ["an object"] });
          if (body.params !== undefined && JSON.stringify(body.params).length > 8 * 1024) return invalid(requestId, { params: ["at most 8 KB of JSON"] });
          if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") return invalid(requestId, { dry_run: ["true or false"] });
          // The DO may never have heard of the job (a lost sync): tell it first.
          await sync(t.row, limits);
          const r = await jobsCall("run", {
            orgId: t.g.orgId,
            projectId: t.g.projectId,
            jobId: t.row.id,
            params: body.params ?? {},
            dryRun: body.dry_run ?? false,
            by,
            limits: doLimits(limits),
          });
          if (r instanceof Response) return r;
          const fire = (r.data as { fire?: { id: string; outcome: string; error: string | null; slot: string; dryRun: boolean; runId?: string | null } | null }).fire ?? null;
          await audit(t.g.orgId, "job.run", t.g.projectId, { job: jobPublicId(t.row.id), dryRun: body.dry_run ?? false, outcome: fire?.outcome ?? null });
          return ok(
            { fire: fire ? { ...fire, id: toPublicId("jf", fire.id), jobId: jobPublicId(t.row.id), ...(fire.runId !== undefined ? { runId: fire.runId ? toPublicId("run", fire.runId) : null } : {}) } : null },
            requestId,
          );
        }
        const pausing = op === "pause";
        const row = await repo.updateJob(t.g.orgId, t.row.id, null, { pausedReason: pausing ? "manual" : null }, writer);
        if (typeof row === "string") return refused(row);
        await sync(row, limits);
        await audit(t.g.orgId, pausing ? "job.paused" : "job.resumed", t.g.projectId, { job: jobPublicId(row.id) });
        const fresh = (await repo.getJob(t.g.orgId, row.id)) ?? row;
        return withEtag(ok(publicJob(fresh, await repo.listSecrets(row.id), true), requestId), fresh.specVersion);
      },
    ],
    [
      "PUT",
      SECRET,
      async (m) => {
        const name = field(() => checkSecretName(decodeURIComponent(m[4] ?? "")), "name");
        if (name instanceof Response) return name;
        const body = await readBody<{ value?: unknown }>(request);
        if (!body || typeof body.value !== "string" || body.value.length === 0) return invalid(requestId, { value: ["the secret's value, a non-empty string"] });
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const r = await jobsCall("secret", { orgId: t.g.orgId, projectId: t.g.projectId, jobId: t.row.id, name, value: body.value, by });
        if (r instanceof Response) return r;
        await audit(t.g.orgId, "job.secret_set", t.g.projectId, { job: jobPublicId(t.row.id), name });
        return ok(r.data, requestId);
      },
    ],
    [
      "DELETE",
      SECRET,
      async (m) => {
        const name = field(() => checkSecretName(decodeURIComponent(m[4] ?? "")), "name");
        if (name instanceof Response) return name;
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const r = await jobsCall("secret", { orgId: t.g.orgId, projectId: t.g.projectId, jobId: t.row.id, name, value: null, by });
        if (r instanceof Response) return r;
        await audit(t.g.orgId, "job.secret_set", t.g.projectId, { job: jobPublicId(t.row.id), name, removed: true });
        return ok(r.data, requestId);
      },
    ],
    [
      "POST",
      ROTATE,
      async (m) => {
        const t = await target(m, "bot.config.write");
        if (!t) return notFound(requestId, "Job not found");
        const triggerId = m[4]!;
        if (!(JSON.parse(t.row.spec) as JobSpec).triggers.some((x) => x.kind === "webhook" && x.id === triggerId)) return notFound(requestId, "No such webhook trigger");
        const r = await jobsCall("webhooks/rotate", { orgId: t.g.orgId, projectId: t.g.projectId, jobId: t.row.id, triggerId });
        if (r instanceof Response) return r;
        await audit(t.g.orgId, "job.webhook_rotated", t.g.projectId, { job: jobPublicId(t.row.id), trigger: triggerId });
        return ok(r.data, requestId);
      },
    ],
    [
      "GET",
      FIRES,
      async (m) => {
        const t = await target(m, "run.read");
        if (!t) return notFound(requestId, "Job not found");
        const url = new URL(request.url);
        const before = url.searchParams.get("before") ?? undefined;
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const fires = await repo.listFires(t.g.orgId, t.row.id, { limit: Number.isFinite(limit) ? limit : 50, ...(before ? { before } : {}) });
        const write = await canWrite(m);
        return list(fires.map((f) => publicFire(f, write)), requestId, fires.length ? fires[fires.length - 1]!.startedAt : null);
      },
    ],
  ];
}
