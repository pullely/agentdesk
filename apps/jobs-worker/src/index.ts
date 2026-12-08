import { agentJobsName, type JobsTenant, type SyncedJob } from "@saas/agent-core/jobs";
import type { JobSpec } from "@saas/contracts/jobs";
import { createJobsRepository, type JobRow } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { fail, invalid, ok, readJson, requestIdOf } from "@saas/worker-kit";
import type { Env } from "./env.js";

export { AgentJobs } from "./agent-jobs.js";

// jobs-worker — internal only (workers_dev off), agentdesk-agent-jobs JB-3.
// Hosts one AgentJobs Durable Object per agent and three doors for the
// fleet: sync (a job changed in D1), run (Run now) and event (a button
// answer, a store change or an inbound webhook; wired in JB-9/JB-10). The
// minute cron is the sweeper: it never fires anything, it only nudges an
// agent's DO whose next_at is more than two minutes in the past.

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

const DOORS: Record<string, string> = {
  "/internal/jobs/sync": "sync",
  "/internal/jobs/run": "run",
  "/internal/jobs/event": "event",
  "/internal/jobs/state": "state",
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
