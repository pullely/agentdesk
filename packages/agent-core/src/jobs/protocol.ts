import type { JobEventFact, JobFireOutcome, JobFireReason, JobSpec } from "@saas/contracts/jobs";

// agentdesk-agent-jobs JB-3: the wire shape of jobs-worker's internal doors
// and of its AgentJobs Durable Object. Callers (bots-worker, the gateway,
// the runtime) have run the access checks; ids are internal uuids.

export interface JobsTenant {
  orgId: string;
  projectId: string;
}

/** A job as D1 holds it, sent to the DO on every change (design §4). */
export interface SyncedJob {
  id: string;
  name: string;
  tz: string;
  enabled: boolean;
  pausedReason: string | null;
  spec: JobSpec;
  specVersion: number;
  /** A tombstone: the DO stops firing it before D1 forgets it. */
  deleted?: boolean;
}

/** The plan's limits the DO applies itself (design §8); null = no limit. */
export interface JobsLimits {
  /** limit.job_fires_monthly, per org: a fire over it records skipped_quota. */
  firesMonthly: number | null;
  /** limit.job_agent_runs (JB-12): false refuses an agent fire as skipped_quota; absent = allowed. */
  agentRuns?: boolean;
}

export interface RunJobCall {
  jobId: string;
  params?: Record<string, unknown>;
  dryRun?: boolean;
  /** user:<id>, mcp:mcc_<hex>, key:<id> — who asked. */
  by: string;
}

export interface JobEventCall {
  kind: "prompt" | "store" | "webhook";
  /** Which job and trigger, for a webhook; omitted otherwise. */
  jobId?: string;
  triggerId?: string;
  facts: JobEventFact;
  /**
   * A store write's new value, for the triggers' `where` filters only: the
   * DO tests it and drops it; it never reaches a fire (design §2.2).
   */
  value?: unknown;
}

/**
 * An agent action's run (JB-11, design §7): jobs-worker → agent-runtime-worker
 * POST /internal/job-run. The prompt and the output key are rendered; the
 * fire's events are inside <untrusted> in the prompt.
 */
export interface AgentJobRun {
  orgId: string;
  projectId: string;
  job: { id: string; name: string };
  fire: { id: string; reason: JobFireReason };
  prompt: string;
  /** A Slack channel the agent is in; absent: a silent run. */
  channel?: string;
  thread: "new" | "per_job";
  /** per_job: the job's thread this month, when one is open. */
  threadTs?: string | null;
  output?: { store: string; key: string };
  maxSteps?: number;
  maxMinutes: number;
  approvalTimeoutMinutes: number;
}

/** What /internal/job-run answers: the run is queued, and where it speaks. */
export interface AgentJobRunAccepted {
  accepted: true;
  teamId: string | null;
  channel: string | null;
  threadTs: string | null;
}

/**
 * A job's agent run reports to its AgentJobs (agent-runtime-worker →
 * POST /internal/jobs/run-report): it started (its run id), it waits for an
 * approval until a time (the fire's lease is held that long), or it ended.
 */
export interface AgentRunReport {
  jobId: string;
  fireId: string;
  state: "started" | "waiting" | "ended";
  runId?: string;
  /** waiting: epoch ms the run may still be waiting until. */
  until?: number;
  outcome?: "succeeded" | "failed" | "timed_out" | "denied";
  error?: string | null;
}

/** An approval in an unattended run waits this long unless the job says (design §7). */
export const APPROVAL_TIMEOUT_DEFAULT_MINUTES = 60;
/** A job run's step cap (design §7). */
export const AGENT_RUN_MAX_STEPS = 50;

export type JobsRequest =
  | ({ op: "sync" } & { job: SyncedJob; limits?: JobsLimits })
  | ({ op: "run" } & RunJobCall & { limits?: JobsLimits })
  | ({ op: "event" } & JobEventCall)
  | ({ op: "report" } & AgentRunReport)
  | { op: "nudge"; jobs?: SyncedJob[]; limits?: JobsLimits }
  | { op: "state" };

export interface FireSummary {
  id: string;
  jobId: string;
  reason: JobFireReason;
  slot: string;
  labels: string[];
  dryRun: boolean;
  outcome: JobFireOutcome;
  error: string | null;
}

export interface JobState {
  id: string;
  name: string;
  enabled: boolean;
  specVersion: number;
  pausedReason: string | null;
  deleted: boolean;
  nextAt: string | null;
  lastFireAt: string | null;
  lastOutcome: string | null;
  failures: number;
}

/** The DO's name: the tenancy rule every DO follows. */
export function agentJobsName(orgId: string, projectId: string): string {
  return `${orgId}:${projectId}`;
}
