import { agentJobsName, type JobsTenant, type SyncedJob } from "@saas/agent-core/jobs";
import { JOB_MAX_SECRETS, JOB_SECRET_NAME_RE, type JobSpec } from "@saas/contracts/jobs";
import { createAgentsRepository, createJobsRepository, createVault, kekRingFromEnv, type JobRow } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { fail, invalid, ok, readJson, requestIdOf, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { rotateWebhook, syncWebhooks, verifyHook } from "./hooks.js";

export { AgentJobs } from "./agent-jobs.js";

// jobs-worker — internal only (workers_dev off), agentdesk-agent-jobs JB-3.
// Hosts one AgentJobs Durable Object per agent and three doors for the
// fleet: sync (a job changed in D1), run (Run now) and event (a button
// answer, a store change or an inbound webhook; wired in JB-9/JB-10). The
// minute cron is the sweeper: it never fires anything, it only nudges an
// agent's DO whose next_at is more than two minutes in the past.
//
// JB-4 adds the secret door: a job's secrets are written to the vault here,
// the one worker that holds VAULT_KEK_V1 for jobs (JB-5 reads them to send
// headers). bots-worker has checked who may set them; a value is never
// returned or logged.
//
// JB-10 adds inbound webhooks: the webhooks door mints and forgets a job's
// webhook secrets as its triggers change (a new secret is returned once),
// the rotate door replaces one, and the hook door is what api-edge's public
// /v1/hooks/jobs/<job>/<trigger> route forwards to: it checks the signature
// and hands the request to the agent's DO, which refuses a replay.

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isTenantId = (v: unknown): v is string => typeof v === "string" && TENANT_ID_RE.test(v);

/** A DO alarm this late looks lost (design §4). */
export const SWEEP_LATE_MS = 2 * 60_000;

/** A D1 row as the DO takes it. */
export function syncedFromRow(r: JobRow): SyncedJob {
  return {
    id: r.id,
    name: r.name,
    tz: r.tz,
    enabled: r.enabled,
    pausedReason: r.pausedReason,
    spec: JSON.parse(r.spec) as JobSpec,
    specVersion: r.specVersion,
    ...(r.deletedAt ? { deleted: true } : {}),
  };
}

export async function callJobs(env: Env, tenant: JobsTenant, body: Record<string, unknown>): Promise<Response> {
  const ns = env.AGENT_JOBS!;
  const stub = ns.get(ns.idFromName(agentJobsName(tenant.orgId, tenant.projectId)));
  return stub.fetch("https://agent-jobs/call", { method: "POST", body: JSON.stringify({ ...body, tenant }) });
}

/** The sweeper: nudge every agent whose DO has an overdue job, with its D1 rows. */
export async function sweep(env: Env, now = Date.now()): Promise<number> {
  if (!env.PLATFORM_DB || !env.AGENT_JOBS) return 0;
  const repo = createJobsRepository(createSqlExecutor(env.PLATFORM_DB));
  const agents = await repo.overdueAgents(new Date(now - SWEEP_LATE_MS).toISOString());
  let nudged = 0;
  for (const a of agents) {
    try {
      const jobs = (await repo.listJobs(a.orgId, a.projectId)).map(syncedFromRow);
      const res = await callJobs(env, a, { op: "nudge", jobs });
      if (res.ok) nudged++;
    } catch (e) {
      console.error("jobs-worker: sweep failed for an agent", e instanceof Error ? e.message : "error");
    }
  }
  if (nudged) console.warn(`jobs-worker: sweeper nudged ${nudged} agent(s)`);
  return nudged;
}

/** A secret value is at most this long. */
export const SECRET_MAX_CHARS = 4096;

export interface SecretCall {
  orgId: string;
  projectId: string;
  jobId: string;
  name: string;
  /** The new value; null removes the secret. */
  value: string | null;
  /** user:<id>, mcp:… — who set it. */
  by: string;
}

/** Set, replace or remove one job secret. The answer names it, never its value. */
export async function setSecret(env: Env, c: SecretCall, requestId: string): Promise<Response> {
  if (!env.PLATFORM_DB) return fail("internal_error", "The database is not bound", 503, requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const jobs = createJobsRepository(db);
  const job = await jobs.getJob(c.orgId, c.jobId);
  if (!job || job.projectId !== c.projectId || job.deletedAt) return fail("not_found", "No such job.", 404, requestId);
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring) return fail("unavailable", "Job secrets are not configured on this deployment (VAULT_KEK_V1).", 503, requestId);
  const vault = createVault(createAgentsRepository(db), ring);
  if (c.value === null) {
    const ref = await jobs.removeSecret(c.jobId, c.name);
    if (!ref) return fail("not_found", `No secret named ${c.name}.`, 404, requestId);
    await vault.remove(c.orgId, ref);
    return ok({ name: c.name, deleted: true }, requestId);
  }
  const existing = await jobs.listSecrets(c.jobId);
  if (!existing.some((s) => s.name === c.name) && existing.length >= JOB_MAX_SECRETS) {
    return fail("conflict", `A job has at most ${JOB_MAX_SECRETS} secrets.`, 409, requestId);
  }
  const ref = await vault.put(c.orgId, "tool_key", c.value);
  const { previousRef } = await jobs.putSecret(c.jobId, c.name, ref, c.by);
  if (previousRef) await vault.remove(c.orgId, previousRef);
  const row = (await jobs.listSecrets(c.jobId)).find((s) => s.name === c.name)!;
  return ok({ name: row.name, setBy: row.setBy, setAt: row.setAt }, requestId);
}

function parseSecretCall(b: Record<string, unknown>): SecretCall | null {
  if (!isTenantId(b.orgId) || !isTenantId(b.projectId) || !isTenantId(b.jobId)) return null;
  if (typeof b.name !== "string" || !JOB_SECRET_NAME_RE.test(b.name)) return null;
  if (b.value !== null && (typeof b.value !== "string" || b.value.length === 0 || b.value.length > SECRET_MAX_CHARS)) return null;
  const by = typeof b.by === "string" && b.by.length <= 200 ? b.by : "unknown";
  return { orgId: b.orgId, projectId: b.projectId, jobId: b.jobId, name: b.name, value: b.value as string | null, by };
}

const DOORS: Record<string, string> = {
  "/internal/jobs/sync": "sync",
  "/internal/jobs/run": "run",
  "/internal/jobs/event": "event",
  "/internal/jobs/state": "state",
  // A job's agent run reports to its DO (JB-11): started, waiting, ended.
  "/internal/jobs/run-report": "report",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdOf(request);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/health") {
        return ok(
          {
            status: "ok",
            service: "jobs-worker",
            environment: env.ENVIRONMENT ?? "unknown",
            jobs: Boolean(env.AGENT_JOBS),
            database: Boolean(env.PLATFORM_DB),
          },
          requestId,
        );
      }
      if (request.method === "POST" && pathname === "/internal/jobs/secret") {
        const body = await readJson<Record<string, unknown>>(request);
        const call = body ? parseSecretCall(body) : null;
        if (!call) return invalid(requestId, { body: [`orgId, projectId, jobId, name (A-Z, 0-9, _) and value (1–${SECRET_MAX_CHARS} characters, or null) are required`] });
        return setSecret(env, call, requestId);
      }
      if (request.method === "POST" && (pathname === "/internal/jobs/webhooks" || pathname === "/internal/jobs/webhooks/rotate")) {
        const b = await readJson<Record<string, unknown>>(request);
        if (!b || !isTenantId(b.orgId) || !isTenantId(b.projectId) || !isTenantId(b.jobId)) return invalid(requestId, { body: ["orgId, projectId and jobId are required"] });
        const at = { orgId: b.orgId, projectId: b.projectId, jobId: b.jobId };
        if (pathname === "/internal/jobs/webhooks") return syncWebhooks(env, at, requestId);
        if (typeof b.triggerId !== "string") return invalid(requestId, { body: ["triggerId is required"] });
        return rotateWebhook(env, { ...at, triggerId: b.triggerId }, requestId);
      }
      const hook = /^\/internal\/jobs\/hook\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (hook) {
        if (request.method !== "POST") return fail("method_not_allowed", "POST only.", 405, requestId);
        return handleHook(env, request, hook[1]!, hook[2]!, requestId);
      }
      const op = DOORS[pathname];
      if (request.method === "POST" && op) {
        if (!env.AGENT_JOBS) return fail("internal_error", "AgentJobs not bound", 503, requestId);
        const body = await readJson<Record<string, unknown>>(request);
        if (!body || !isTenantId(body.orgId) || !isTenantId(body.projectId)) {
          return invalid(requestId, { body: ["orgId and projectId are required"] });
        }
        const { orgId, projectId, ...call } = body;
        const res = await callJobs(env, { orgId, projectId }, { ...call, op });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      }
      return fail("not_found", `Route not found: ${pathname}`, 404, requestId);
    } catch (err) {
      console.error("jobs-worker: unhandled", err instanceof Error ? err.message : "error");
      return fail("internal_error", "Internal error", 500, requestId);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;

/** An inbound webhook (design §2.3): verified here, fired by the agent's DO. Answers 202 {fire}. */
export async function handleHook(env: Env, request: Request, jobPublicId: string, triggerId: string, requestId: string, now = Date.now()): Promise<Response> {
  if (!env.AGENT_JOBS) return fail("internal_error", "AgentJobs not bound", 503, requestId);
  const raw = await request.text();
  const v = await verifyHook(env, jobPublicId, triggerId, request.headers, raw, now);
  if (!v.ok) return fail(v.code, v.message, v.status, requestId);
  const res = await callJobs(
    env,
    { orgId: v.job.orgId, projectId: v.job.projectId },
    { op: "event", kind: "webhook", jobId: v.job.id, triggerId, nonce: v.signature, facts: { kind: "webhook", trigger: triggerId, at: v.at, body: v.body } },
  );
  const out = (await res.json().catch(() => null)) as { data?: { replay?: boolean; fired?: Array<{ id: string; outcome: string }> } } | null;
  if (!res.ok || !out?.data) return fail("internal_error", "The job could not take the request.", 500, requestId);
  if (out.data.replay) return fail("unauthenticated", "This request was already received (replay).", 401, requestId);
  const fire = out.data.fired?.[0];
  return new Response(JSON.stringify({ data: { fire: fire ? { id: toPublicId("jf", fire.id), outcome: fire.outcome } : null }, meta: { requestId } }), {
    status: 202,
    headers: { "content-type": "application/json", "x-request-id": requestId },
  });
}
