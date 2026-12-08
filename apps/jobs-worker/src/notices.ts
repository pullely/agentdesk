import type { JobFireOutcome, JobFireReason } from "@saas/contracts/jobs";
import type { JobsTenant } from "@saas/agent-core/jobs";
import { createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createEventsRepository } from "@saas/db/events";
import type { SqlExecutor } from "@saas/db/d1";
import { recordAudit, toPublicId } from "@saas/worker-kit";
import { fireUrl } from "./actions.js";
import type { Env } from "./env.js";

// agentdesk-agent-jobs JB-8 — what a finished fire tells the rest of
// agentdesk (design §9): job.fired or job.failed to the event log (where
// outgoing webhooks pick them up), a one-line notice in the org's
// management channel when it failed (at most once an hour per job, the
// caller's count), and the auto-pause's own event and notice.

/** Outcomes that count as a failure: they are job.failed and they count towards the auto-pause. */
export const FAILED_OUTCOMES: ReadonlySet<JobFireOutcome> = new Set(["failed", "timed_out", "relay_closed"]);
/** Outcomes of a fire that ran (or rendered, dry): job.fired. Skips are in history only. */
const FIRED_OUTCOMES: ReadonlySet<JobFireOutcome> = new Set(["succeeded", "dry_run", "denied"]);
/** A job's failure notice is posted at most this often. */
export const NOTICE_EVERY_MS = 3600_000;

const SYSTEM = { subjectId: "jobs-worker", subjectType: "system" };

export interface FinishedFire {
  jobId: string;
  name: string;
  fireId: string;
  reason: JobFireReason;
  slot: string;
  outcome: JobFireOutcome;
  attempt: number;
  dryRun: boolean;
  httpStatus: number | null;
  error: string | null;
}

/** job.fired or job.failed, appended to the event log; nothing for a skipped fire. */
export async function emitFireEvent(db: SqlExecutor, tenant: JobsTenant, f: FinishedFire): Promise<"job.fired" | "job.failed" | null> {
  const type = FAILED_OUTCOMES.has(f.outcome) ? "job.failed" : FIRED_OUTCOMES.has(f.outcome) ? "job.fired" : null;
  if (!type) return null;
  const job = toPublicId("job", f.jobId);
  const fire = toPublicId("jf", f.fireId);
  try {
    await createEventsRepository(db).appendEvent({
      id: crypto.randomUUID(),
      type,
      version: 1,
      source: "jobs-worker",
      occurredAt: new Date(),
      actorType: SYSTEM.subjectType,
      actorId: SYSTEM.subjectId,
      orgId: tenant.orgId,
      projectId: tenant.projectId,
      subjectKind: "job",
      subjectId: job,
      requestId: `job_fire_${f.fireId}`,
      // One event per finished fire, however often the DO is asked.
      idempotencyKey: `${type}:${f.fireId}`,
      payload: {
        job,
        name: f.name,
        agent: toPublicId("prj", tenant.projectId),
        fire,
        reason: f.reason,
        slot: f.slot,
        outcome: f.outcome,
        attempt: f.attempt,
        dry_run: f.dryRun,
        http_status: f.httpStatus,
        error: f.error ? f.error.slice(0, 300) : null,
      },
    });
  } catch (e) {
    console.error("jobs-worker: fire event not recorded", e instanceof Error ? e.message : "error");
  }
  return type;
}

/** The auto-pause, as an audited event (design §9). */
export async function emitAutoPause(db: SqlExecutor, tenant: JobsTenant, jobId: string, failures: number): Promise<void> {
  await recordAudit(db, {
    actor: SYSTEM,
    requestId: `job_pause_${jobId}_${Date.now()}`,
    orgId: tenant.orgId,
    projectId: tenant.projectId,
    type: "job.paused",
    source: "jobs-worker",
    subjectKind: "project",
    subjectId: tenant.projectId,
    payload: { job: toPublicId("job", jobId), reason: "failures", failures },
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Slack mrkdwn: text that cannot open a link, a mention or formatting. */
const plain = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

/** The short reason a notice gives: the error, else the HTTP status, else the outcome. */
export function shortReason(f: Pick<FinishedFire, "outcome" | "httpStatus" | "error">): string {
  if (f.error) return clip(f.error.replace(/\s+/g, " ").trim(), 140);
  if (f.httpStatus) return `HTTP ${f.httpStatus}`;
  return f.outcome.replace(/_/g, " ");
}

/** `⚠️ <job> failed: <short reason> · <console link>` (design §9), or the pause line. */
export function noticeText(env: Env, tenant: JobsTenant, agentName: string | null, f: FinishedFire, paused: number | null): string {
  const who = `*${plain(agentName ?? "An agent")}* / \`${plain(f.name)}\``;
  const url = fireUrl(env, tenant, f.jobId, f.fireId);
  const link = url ? ` · <${url}|open in agentdesk>` : "";
  const why = plain(shortReason(f));
  return paused !== null
    ? `⏸️ ${who} paused after ${paused} failures in a row: ${why}. It fires again once someone resumes it${link}`
    : `⚠️ ${who} failed: ${why}${link}`;
}

const slackApi = (env: Env) => (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");

/** One line in the org's management channel, as the shared app. False when there is none. */
export async function postNotice(env: Env, db: SqlExecutor, orgId: string, text: string): Promise<boolean> {
  try {
    const channel = await createSlackAdminRepository(db).managementChannel(orgId);
    if (!channel) return false;
    const repo = createAgentsRepository(db);
    const inst = (await repo.listInstallations(orgId)).find((i) => i.teamId === channel.teamId && i.mode === "shared" && i.status === "active");
    const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
    if (!inst?.botTokenSecretId || !ring) return false;
    const token = await createVault(repo, ring).get(orgId, inst.botTokenSecretId);
    if (!token) return false;
    const res = await fetch(`${slackApi(env)}chat.postMessage`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: channel.channelId, text, unfurl_links: false, unfurl_media: false }),
    });
    const out = (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean };
    return out.ok === true;
  } catch (e) {
    console.error("jobs-worker: notice not posted", e instanceof Error ? e.message : "error");
    return false;
  }
}
