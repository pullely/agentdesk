import type { JobSpec } from "@saas/contracts/jobs";
import { createAgentsRepository, createJobsRepository, createVault, kekRingFromEnv, type JobRow } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { fail, ok, parsePublicId, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";

// agentdesk-agent-jobs JB-10: inbound webhooks (design §2.3).
//
//   URL        https://<api-edge>/v1/hooks/jobs/<job_…>/<jt_…>
//   headers    X-Agentdesk-Timestamp: <unix seconds>
//              X-Agentdesk-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>">
//
// The URL is not the credential: the trigger's secret is. A request is taken
// within ±5 minutes of its timestamp, signed with the current secret or,
// for 24 hours after a rotation, the previous one. The DO refuses a
// signature it has seen in the last 10 minutes (a replay). The secret is
// shown once, when the trigger is saved or rotated; the vault keeps it
// (purpose tool_key), D1 names the vault entry (agent_job_webhooks).

export const WEBHOOK_MAX_BODY = 32 * 1024;
export const WEBHOOK_WINDOW_S = 300;
export const ROTATION_OVERLAP_MS = 24 * 3600 * 1000;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** A trigger's URL, on the public API origin. */
export function webhookUrl(env: Env, jobId: string, triggerId: string): string {
  const base = (env.PUBLIC_API_ORIGIN ?? "").replace(/\/+$/, "");
  return `${base}/v1/hooks/jobs/${toPublicId("job", jobId)}/${triggerId}`;
}

export function newWebhookSecret(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `whsec_${hex(b.buffer)}`;
}

/** v1=<hex HMAC-SHA256 of "<timestamp>.<body>"> with the secret. */
export async function signWebhook(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1=${hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`)))}`;
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const webhookTriggers = (spec: JobSpec) => (spec.triggers ?? []).filter((t) => t.kind === "webhook" && typeof t.id === "string").map((t) => t.id!);

interface JobAt {
  orgId: string;
  projectId: string;
  jobId: string;
}

async function liveJob(env: Env, c: JobAt): Promise<JobRow | null> {
  const job = await createJobsRepository(createSqlExecutor(env.PLATFORM_DB!)).getJob(c.orgId, c.jobId);
  return job && job.projectId === c.projectId && !job.deletedAt ? job : null;
}

/**
 * Bring a job's webhook secrets in line with its spec: a new webhook trigger
 * gets a secret (returned this once), a removed one loses its secrets. A
 * deleted job loses them all.
 */
export async function syncWebhooks(env: Env, c: JobAt, requestId: string): Promise<Response> {
  if (!env.PLATFORM_DB) return fail("internal_error", "The database is not bound", 503, requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const jobs = createJobsRepository(db);
  const job = await jobs.getJob(c.orgId, c.jobId);
  if (!job || job.projectId !== c.projectId) return fail("not_found", "No such job.", 404, requestId);
  const wanted = job.deletedAt ? [] : webhookTriggers(JSON.parse(job.spec) as JobSpec);
  const have = await jobs.listWebhooks(c.jobId);
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  const missing = wanted.filter((t) => !have.some((h) => h.triggerId === t));
  if (missing.length && !ring) return fail("unavailable", "Webhook secrets are not configured on this deployment (VAULT_KEK_V1).", 503, requestId);
  const vault = ring ? createVault(createAgentsRepository(db), ring) : null;
  for (const h of have) {
    if (wanted.includes(h.triggerId)) continue;
    for (const ref of await jobs.deleteWebhook(h.triggerId)) await vault?.remove(c.orgId, ref);
  }
  const out: Array<{ trigger: string; url: string; secret: string | null }> = [];
  for (const t of wanted) {
    let secret: string | null = null;
    if (missing.includes(t)) {
      const value = newWebhookSecret();
      const ref = await vault!.put(c.orgId, "tool_key", value);
      if (await jobs.createWebhook(c.jobId, t, ref)) secret = value;
      else await vault!.remove(c.orgId, ref);
    }
    out.push({ trigger: t, url: webhookUrl(env, c.jobId, t), secret });
  }
  return ok({ webhooks: out }, requestId);
}

/** A new secret for one webhook trigger; the old one works for 24 more hours. */
export async function rotateWebhook(env: Env, c: JobAt & { triggerId: string }, requestId: string, now = Date.now()): Promise<Response> {
  if (!env.PLATFORM_DB) return fail("internal_error", "The database is not bound", 503, requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const jobs = createJobsRepository(db);
  const job = await liveJob(env, c);
  const hook = job ? await jobs.getWebhook(c.triggerId) : null;
  if (!job || (hook && hook.jobId !== c.jobId) || !webhookTriggers(JSON.parse(job.spec) as JobSpec).includes(c.triggerId)) {
    return fail("not_found", "No such webhook trigger.", 404, requestId);
  }
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring) return fail("unavailable", "Webhook secrets are not configured on this deployment (VAULT_KEK_V1).", 503, requestId);
  const vault = createVault(createAgentsRepository(db), ring);
  const value = newWebhookSecret();
  const ref = await vault.put(c.orgId, "tool_key", value);
  const url = webhookUrl(env, c.jobId, c.triggerId);
  if (!hook) {
    // A trigger whose secret was never made (its save could not reach the vault): this makes it.
    if (!(await jobs.createWebhook(c.jobId, c.triggerId, ref))) {
      await vault.remove(c.orgId, ref);
      return fail("conflict", "The trigger's secret changed meanwhile; rotate again.", 409, requestId);
    }
    return ok({ trigger: c.triggerId, url, secret: value, previousValidUntil: null }, requestId);
  }
  const rotated = await jobs.rotateWebhook(c.triggerId, ref, new Date(now).toISOString());
  if (rotated?.retiredRef) await vault.remove(c.orgId, rotated.retiredRef);
  return ok({ trigger: c.triggerId, url, secret: value, previousValidUntil: new Date(now + ROTATION_OVERLAP_MS).toISOString() }, requestId);
}

export type HookVerdict =
  | { ok: true; job: JobRow; triggerId: string; signature: string; body: unknown; at: string }
  | { ok: false; status: 400 | 401 | 404 | 413 | 503; code: string; message: string };

const refuse = (status: 400 | 401 | 404 | 413 | 503, code: string, message: string): HookVerdict => ({ ok: false, status, code, message });
const UNSIGNED = refuse(401, "unauthenticated", "The signature or the timestamp is not valid.");

/** Check one inbound request: the job and trigger, size, timestamp and signature. */
export async function verifyHook(env: Env, jobPublicId: string, triggerId: string, headers: Headers, raw: string, now = Date.now()): Promise<HookVerdict> {
  if (!env.PLATFORM_DB) return refuse(503, "unavailable", "The database is not bound.");
  const jobId = parsePublicId(jobPublicId, "job");
  if (!jobId || !/^jt_[A-Za-z0-9]{6,32}$/.test(triggerId)) return refuse(404, "not_found", "No such webhook.");
  const db = createSqlExecutor(env.PLATFORM_DB);
  const jobs = createJobsRepository(db);
  const hook = await jobs.getWebhook(triggerId);
  if (!hook || hook.jobId !== jobId) return refuse(404, "not_found", "No such webhook.");
  const { rows } = await db.execute(`SELECT org_id FROM agent_jobs WHERE id = $1`, [jobId]);
  const job = rows[0] ? await jobs.getJob(String(rows[0].org_id), jobId) : null;
  if (!job || job.deletedAt || !webhookTriggers(JSON.parse(job.spec) as JobSpec).includes(triggerId)) return refuse(404, "not_found", "No such webhook.");
  if (enc.encode(raw).length > WEBHOOK_MAX_BODY) return refuse(413, "payload_too_large", `The body is at most ${WEBHOOK_MAX_BODY / 1024} KB.`);

  const ts = headers.get("x-agentdesk-timestamp") ?? "";
  const given = (headers.get("x-agentdesk-signature") ?? "").split(",").map((s) => s.trim()).filter((s) => s.startsWith("v1="));
  if (!/^\d{9,11}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > WEBHOOK_WINDOW_S || !given.length) return UNSIGNED;

  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring) return refuse(503, "unavailable", "Webhook secrets are not configured on this deployment.");
  const vault = createVault(createAgentsRepository(db), ring);
  const refs = [hook.secretRef];
  if (hook.previousRef && hook.rotatedAt && now - Date.parse(hook.rotatedAt) < ROTATION_OVERLAP_MS) refs.push(hook.previousRef);
  let matched: string | null = null;
  for (const ref of refs) {
    const secret = await vault.get(job.orgId, ref);
    if (!secret) continue;
    const want = await signWebhook(secret, ts, raw);
    const hit = given.find((g) => sameString(g, want));
    if (hit) {
      matched = hit;
      break;
    }
  }
  if (!matched) return UNSIGNED;

  let body: unknown;
  try {
    body = raw.length ? JSON.parse(raw) : null;
  } catch {
    return refuse(400, "invalid", "The body is not JSON.");
  }
  return { ok: true, job, triggerId, signature: matched.slice(3), body, at: new Date(now).toISOString() };
}
