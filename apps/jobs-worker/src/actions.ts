import type { JobFireOutcome, JobFireReason, JobSpec } from "@saas/contracts/jobs";
import { fireVars, JOBS_ALLOWLIST_SETTING, parseAllowList, renderTemplate, sendHttp, specSecretRefs, JOBS_SIGNING_SECRET, type Fetcher, type JobsTenant } from "@saas/agent-core/jobs";
import type { RelayAction } from "@saas/contracts/jobs";
import { createAgentsRepository, createJobsRepository, createRelaysRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { parsePublicId } from "@saas/worker-kit";
import { createSqlExecutor } from "@saas/db/d1";
import { toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";

// agentdesk-agent-jobs: what a fire does. JB-3 shipped the noop; JB-5 makes
// the http action real (design §3.1): the request is rendered with the
// job's secrets from the vault, checked (URL, org allow-list, resolved
// addresses), sent without following redirects, and its status, time,
// excerpt and captured values are kept. JB-10 makes the relay action real
// (design §3.2): one `job` event on the relay, which wakes a session blocked
// in `wait`; an ended relay is `relay_closed`, never retried. The agent
// action (JB-11) still records itself until its task lands.

export interface FireContext {
  env: Env;
  tenant: JobsTenant | null;
  job: { id: string; name: string; tz: string; spec: JobSpec };
  fire: {
    id: string;
    slot: string;
    reason: JobFireReason;
    labels: string[];
    params: Record<string, unknown>;
    events: unknown[];
    /** Events past the 50 the fire carries (JB-9). */
    eventsDropped?: number;
    dryRun: boolean;
    by: string | null;
    at: number;
  };
  /** 1 for the first try; the retry number + 1 after. */
  attempt: number;
  now: () => number;
  /** Outbound fetch and DNS; tests replace them. */
  fetch: Fetcher;
  resolve?: (host: string) => Promise<string[]>;
}

export interface ActionResult {
  outcome: JobFireOutcome;
  httpStatus?: number | null;
  durationMs?: number | null;
  responseExcerpt?: string | null;
  captured?: Record<string, unknown> | null;
  runId?: string | null;
  error?: string | null;
  attempt?: number;
  /** The attempt failed in a way the retry policy covers. */
  retryable?: boolean;
  retryAfterMs?: number | null;
}

/** The fire's public link in the console (console.fire_url). */
export function fireUrl(env: Env, tenant: JobsTenant, jobId: string, fireId: string): string {
  if (!env.CONSOLE_URL) return "";
  const base = env.CONSOLE_URL.replace(/\/+$/, "");
  return `${base}/orgs/${toPublicId("org", tenant.orgId)}/agents/${toPublicId("prj", tenant.projectId)}/jobs/${toPublicId("job", jobId)}?fire=${toPublicId("jf", fireId)}`;
}

/** The job's secrets the action reads, NAME → value, from the vault. */
async function loadSecrets(ctx: FireContext, tenant: JobsTenant): Promise<Record<string, string>> {
  const spec = ctx.job.spec;
  const wanted = new Set(specSecretRefs(spec));
  if (spec.action.kind === "http" && spec.action.sign) wanted.add(JOBS_SIGNING_SECRET);
  if (!wanted.size || !ctx.env.PLATFORM_DB) return {};
  const db = createSqlExecutor(ctx.env.PLATFORM_DB);
  const rows = (await createJobsRepository(db).listSecrets(ctx.job.id)).filter((r) => wanted.has(r.name));
  if (!rows.length) return {};
  const ring = kekRingFromEnv(ctx.env as unknown as Record<string, unknown>);
  if (!ring) throw new Error("the job's secrets cannot be read here (no vault key)");
  const vault = createVault(createAgentsRepository(db), ring);
  const out: Record<string, string> = {};
  for (const r of rows) {
    const v = await vault.get(tenant.orgId, r.vaultRef);
    if (v !== null) out[r.name] = v;
  }
  return out;
}

export async function runAction(ctx: FireContext): Promise<ActionResult> {
  if (ctx.fire.dryRun) return { outcome: "dry_run" };
  const action = ctx.job.spec.action;
  if (action.kind === "agent") return { outcome: "succeeded" };
  const tenant = ctx.tenant;
  if (!tenant) return { outcome: "failed", error: "the agent is not known to the scheduler yet" };
  if (action.kind === "relay") return runRelay(ctx, tenant, action);

  const repo = ctx.env.PLATFORM_DB ? createJobsRepository(createSqlExecutor(ctx.env.PLATFORM_DB)) : null;
  const [secrets, agentName, allowRaw, earlier] = await Promise.all([
    loadSecrets(ctx, tenant),
    repo?.agentName(tenant.orgId, tenant.projectId) ?? null,
    repo?.orgSetting(tenant.orgId, JOBS_ALLOWLIST_SETTING) ?? null,
    repo ? repo.firedSince(ctx.job.id, startOfLocalDay(ctx.fire.at, ctx.job.tz), ctx.fire.id).catch(() => false) : false,
  ]);
  const jobPublic = toPublicId("job", ctx.job.id);
  const firePublic = toPublicId("jf", ctx.fire.id);
  const vars = fireVars({
    job: { id: jobPublic, name: ctx.job.name },
    agent: { id: toPublicId("prj", tenant.projectId), name: agentName ?? "" },
    orgId: toPublicId("org", tenant.orgId),
    tz: ctx.job.tz,
    fire: { id: firePublic, reason: ctx.fire.reason, at: ctx.fire.at, slot: ctx.fire.slot, labels: ctx.fire.labels, events: ctx.fire.events, eventsDropped: ctx.fire.eventsDropped ?? 0, firstToday: !earlier },
    params: { ...ctx.job.spec.params, ...ctx.fire.params },
    dryRun: false,
    consoleFireUrl: fireUrl(ctx.env, tenant, ctx.job.id, ctx.fire.id),
  });
  const r = await sendHttp(action, {
    fetch: ctx.fetch,
    ...(ctx.resolve ? { resolve: ctx.resolve } : {}),
    allowList: parseAllowList(allowRaw),
    secrets,
    vars,
    ids: { jobId: jobPublic, fireId: firePublic },
    now: ctx.now,
  });
  return {
    outcome: r.outcome,
    httpStatus: r.httpStatus,
    durationMs: r.durationMs,
    responseExcerpt: r.responseExcerpt,
    captured: r.captured,
    error: r.error,
    attempt: ctx.attempt,
    retryable: r.retryable,
    retryAfterMs: r.retryAfterMs,
  };
}

/**
 * The relay action: one `job` event on the named relay (or the most recently
 * opened relay of this agent by a client the job's creator granted, for
 * "latest"), with {job, fire, reason, labels, events, text}. A session in
 * `wait` returns with it at once.
 */
async function runRelay(ctx: FireContext, tenant: JobsTenant, action: RelayAction): Promise<ActionResult> {
  if (!ctx.env.PLATFORM_DB) return { outcome: "failed", error: "the database is not bound" };
  const db = createSqlExecutor(ctx.env.PLATFORM_DB);
  const relays = createRelaysRepository(db);
  const jobs = createJobsRepository(db);
  let relay;
  if (action.relay === "latest") {
    const job = await jobs.getJob(tenant.orgId, ctx.job.id);
    relay = job ? await relays.latestRelayOf(tenant.orgId, tenant.projectId, job.createdBy) : null;
    if (!relay) return { outcome: "relay_closed", error: "no relay has been opened for this agent by its owner's clients" };
  } else {
    const id = parsePublicId(action.relay, "rly");
    relay = id ? await relays.getRelayById(id) : null;
    if (!relay || relay.orgId !== tenant.orgId || relay.projectId !== tenant.projectId) return { outcome: "failed", error: `no relay ${action.relay} for this agent` };
  }
  if (relay.status === "ended" || relay.status === "stopped") return { outcome: "relay_closed", error: `the relay ${action.relay === "latest" ? "(latest) " : ""}has ended` };
  const firePublic = toPublicId("jf", ctx.fire.id);
  let text: string | null = null;
  if (action.text) {
    const agentName = await jobs.agentName(tenant.orgId, tenant.projectId);
    const vars = fireVars({
      job: { id: toPublicId("job", ctx.job.id), name: ctx.job.name },
      agent: { id: toPublicId("prj", tenant.projectId), name: agentName ?? "" },
      orgId: toPublicId("org", tenant.orgId),
      tz: ctx.job.tz,
      fire: { id: firePublic, reason: ctx.fire.reason, at: ctx.fire.at, slot: ctx.fire.slot, labels: ctx.fire.labels, events: ctx.fire.events, eventsDropped: ctx.fire.eventsDropped ?? 0 },
      params: { ...ctx.job.spec.params, ...ctx.fire.params },
      consoleFireUrl: fireUrl(ctx.env, tenant, ctx.job.id, ctx.fire.id),
    });
    text = renderTemplate(action.text, vars, "text").slice(0, 2000);
  }
  const payload = {
    job: toPublicId("job", ctx.job.id),
    name: ctx.job.name,
    fire: firePublic,
    reason: ctx.fire.reason,
    labels: ctx.fire.labels,
    events: ctx.fire.events,
    ...(ctx.fire.eventsDropped ? { events_dropped: ctx.fire.eventsDropped } : {}),
    text,
  };
  const event = await relays.addEvent({ relayId: relay.id, kind: "job", text: JSON.stringify(payload), ts: `job:${ctx.fire.id}` });
  return { outcome: "succeeded", responseExcerpt: event ? `relay event ${event.seq}` : "already on the relay" };
}

/** Midnight of the fire's local day, as a UTC ISO time (fire.first_today). */
function startOfLocalDay(at: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0) % 24;
  const sinceMidnight = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000 + (at % 1000);
  return new Date(at - sinceMidnight).toISOString();
}
