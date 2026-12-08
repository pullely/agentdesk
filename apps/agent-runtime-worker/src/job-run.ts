import type { AgentJobRun, AgentJobRunAccepted, AgentRunReport } from "@saas/agent-core/jobs";
import { createAgentMcpRepository, createSlackAdminRepository, createVault, kekRingFromEnv, type AgentsRepository, type SlackInstallation } from "@saas/db/agents";
import { toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { botIdentity, loadBot, repoFor } from "./engine.js";
import { slackClient } from "./slack-api.js";
import { threadName } from "./thread-agent.js";

// agentdesk-agent-jobs JB-11 — a job's agent run (design §7). jobs-worker
// calls POST /internal/job-run; this door checks the agent has a published
// config, works out where the run speaks, and queues it on that thread's
// ThreadAgent, which runs it on its alarm (the FIFO a Slack turn uses) and
// reports to jobs-worker when it starts, waits for an approval, and ends.
//
//   channel   a new thread in that channel (thread "new": one per fire;
//             "per_job": one per job and month, opened by the first fire).
//             The run lives in the thread's own ThreadAgent, so a person's
//             reply there is the thread's next turn.
//   silent    a ThreadAgent of its own, named for the fire, with the org's
//             management channel for any approval card.

/** What the ThreadAgent queues for a job run. */
export interface JobTurn {
  kind: "job";
  run: AgentJobRun;
  teamId: string | null;
  /** The run's channel, or the management channel of a silent run (its approval cards). */
  channelId: string | null;
  /** The run's thread; null for a silent run. */
  threadTs: string | null;
  silent: boolean;
  botTokenSecretId: string | null;
  botUserId: string | null;
}

export class JobRunRefusal extends Error {
  constructor(
    readonly code: "invalid" | "no_published" | "not_in_channel" | "slack",
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const SLACK_CHANNEL_RE = /^[CGD][A-Z0-9]{2,20}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Check the shape jobs-worker sends; null if it is not one. */
export function parseJobRun(b: unknown): AgentJobRun | null {
  if (!b || typeof b !== "object") return null;
  const r = b as Record<string, unknown>;
  const job = r.job as Record<string, unknown> | undefined;
  const fire = r.fire as Record<string, unknown> | undefined;
  if (typeof r.orgId !== "string" || !TENANT_ID_RE.test(r.orgId) || typeof r.projectId !== "string" || !TENANT_ID_RE.test(r.projectId)) return null;
  if (!job || typeof job.id !== "string" || !TENANT_ID_RE.test(job.id) || typeof job.name !== "string") return null;
  if (!fire || typeof fire.id !== "string" || !TENANT_ID_RE.test(fire.id) || typeof fire.reason !== "string") return null;
  if (typeof r.prompt !== "string" || !r.prompt.trim()) return null;
  if (r.channel !== undefined && (typeof r.channel !== "string" || !SLACK_CHANNEL_RE.test(r.channel))) return null;
  if (r.thread !== "new" && r.thread !== "per_job") return null;
  if (typeof r.maxMinutes !== "number" || typeof r.approvalTimeoutMinutes !== "number") return null;
  return r as unknown as AgentJobRun;
}

/** The installation the agent speaks through in a workspace: its own app, else the shared one. */
async function installationFor(repo: AgentsRepository, orgId: string, projectId: string, teamId: string): Promise<SlackInstallation | null> {
  const installs = (await repo.listInstallations(orgId)).filter((i) => i.teamId === teamId && i.status === "active" && i.botTokenSecretId);
  return installs.find((i) => i.mode === "byo" && i.projectId === projectId) ?? installs.find((i) => i.mode === "shared") ?? null;
}

const plain = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

/** Queue a job's agent run; answers where it speaks. */
export async function startJobRun(env: Env, run: AgentJobRun): Promise<AgentJobRunAccepted> {
  if (!env.THREAD_AGENT) throw new Error("ThreadAgent not bound");
  const { db, repo } = repoFor(env);
  const bot = await loadBot(repo, run.orgId, run.projectId, { kind: "published" });
  if (!bot) throw new JobRunRefusal("no_published", "The agent has no published configuration: a job runs the published one.", 409);

  let turn: JobTurn;
  let name: string;
  if (run.channel) {
    const where = (await createAgentMcpRepository(db).agentChannels(run.orgId, run.projectId)).find((c) => c.channelId === run.channel);
    if (!where) throw new JobRunRefusal("not_in_channel", `The agent is not in channel ${run.channel}.`, 409);
    const inst = await installationFor(repo, run.orgId, run.projectId, where.teamId);
    const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
    const token = inst?.botTokenSecretId && ring ? await createVault(repo, ring).get(run.orgId, inst.botTokenSecretId) : null;
    if (!inst || !token) throw new JobRunRefusal("slack", "The agent has no Slack installation in that workspace.", 409);
    let threadTs = run.thread === "per_job" ? (run.threadTs ?? null) : null;
    if (!threadTs) {
      const label = run.thread === "per_job" ? `${new Date().toISOString().slice(0, 7)} thread` : run.fire.reason;
      const posted = await slackClient(token, env.SLACK_API_URL).postMessage({
        channel: run.channel,
        text: `🕘 *${plain(run.job.name)}* · ${plain(label)}`,
        ...botIdentity(bot, env.PUBLIC_API_ORIGIN),
      });
      if (!posted.ok || !posted.ts) throw new JobRunRefusal("slack", `Slack: ${posted.error ?? "the run's thread was not opened"}`, 502);
      threadTs = posted.ts;
    }
    turn = { kind: "job", run, teamId: where.teamId, channelId: run.channel, threadTs, silent: false, botTokenSecretId: inst.botTokenSecretId, botUserId: inst.botUserId };
    name = threadName({ orgId: run.orgId, projectId: run.projectId, teamId: where.teamId, channelId: run.channel, threadTs });
  } else {
    // A silent run: approvals go to the org's management channel, through the shared app.
    const mgmt = await createSlackAdminRepository(db).managementChannel(run.orgId);
    const inst = mgmt ? await installationFor(repo, run.orgId, run.projectId, mgmt.teamId) : null;
    turn = {
      kind: "job",
      run,
      teamId: mgmt?.teamId ?? null,
      channelId: inst ? mgmt!.channelId : null,
      threadTs: null,
      silent: true,
      botTokenSecretId: inst?.botTokenSecretId ?? null,
      botUserId: inst?.botUserId ?? null,
    };
    name = silentRunName(run.orgId, run.projectId, mgmt?.teamId ?? null, run.fire.id);
  }
  const stub = env.THREAD_AGENT.get(env.THREAD_AGENT.idFromName(name));
  const res = await stub.fetch("https://thread-agent/job", { method: "POST", body: JSON.stringify(turn) });
  if (!res.ok) throw new Error(`the run was not queued (${res.status})`);
  return { accepted: true, teamId: turn.teamId, channel: turn.silent ? null : turn.channelId, threadTs: turn.threadTs };
}

/**
 * A silent run's ThreadAgent: five parts like a thread's, so an approval
 * card's click (checked by org and workspace) reaches it.
 */
export function silentRunName(orgId: string, projectId: string, teamId: string | null, fireId: string): string {
  return `${orgId}:${projectId}:${teamId ?? "-"}:job:${fireId}`;
}

/** Tell the job's AgentJobs how its run is going (best-effort; an `ended` report is tried twice). */
export async function reportRun(env: Env, run: AgentJobRun, report: Omit<AgentRunReport, "jobId" | "fireId">): Promise<void> {
  if (!env.JOBS_WORKER) return;
  const body = JSON.stringify({ orgId: run.orgId, projectId: run.projectId, jobId: run.job.id, fireId: run.fire.id, ...report });
  const tries = report.state === "ended" ? 2 : 1;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await env.JOBS_WORKER.fetch("https://jobs.internal/internal/jobs/run-report", { method: "POST", headers: { "content-type": "application/json" }, body });
      if (res.ok) return;
    } catch {
      // tried again below, or the fire's lease ends it
    }
  }
  console.error("agent-runtime: job run report not delivered", report.state, toPublicId("jf", run.fire.id));
}
