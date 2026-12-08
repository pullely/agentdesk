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

export type JobsRequest =
  | ({ op: "sync" } & { job: SyncedJob; limits?: JobsLimits })
  | ({ op: "run" } & RunJobCall & { limits?: JobsLimits })
  | ({ op: "event" } & JobEventCall)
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
