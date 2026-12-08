// agentdesk-agent-jobs (JB): the wire types of an agent's jobs. A job belongs
// to one agent (prj_…) and is triggers plus exactly one action (design §1).
// Ids: job_ (job), jt_ (trigger), jf_ (fire). The validator lives in
// @saas/agent-core/jobs (parseJobSpec); these are the shapes it returns.

export const JOB_NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const JOB_SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,39}$/;
export const JOB_MAX_TRIGGERS = 20;
export const JOB_MAX_SECRETS = 10;
export const JOB_MAX_CAPTURES = 5;

export type JobTriggerKind = "cron" | "once" | "prompt" | "store" | "webhook" | "manual";

interface TriggerBase {
  /** jt_…, assigned by agentdesk when the job is saved. */
  id?: string;
}

export interface CronTrigger extends TriggerBase {
  kind: "cron";
  /** 5 fields, or @hourly, @daily, @weekly, @monthly. */
  expr: string;
  label?: string;
  /** Merged over the job's params when this entry fires. */
  params?: Record<string, unknown>;
}

export interface OnceTrigger extends TriggerBase {
  kind: "once";
  /** An ISO time with an offset. */
  at: string;
  label?: string;
}

export interface PromptTrigger extends TriggerBase {
  kind: "prompt";
  choices?: string[];
  /** "own" (default): prompts this agent posted; or a list of mpr_ ids. */
  prompts?: "own" | string[];
  asked_by?: string;
  debounce_seconds?: number;
}

export type StoreOp = "put" | "update" | "delete" | "expire";

export interface StoreTrigger extends TriggerBase {
  kind: "store";
  store: string;
  prefix?: string;
  ops: StoreOp[];
  /** Up to 3 filters on the new value, the datastore's grammar. */
  where?: Array<{ path: string; op: string; value?: unknown }>;
  debounce_seconds?: number;
}

export interface WebhookTrigger extends TriggerBase {
  kind: "webhook";
}

export interface ManualTrigger extends TriggerBase {
  kind: "manual";
}

export type JobTrigger = CronTrigger | OnceTrigger | PromptTrigger | StoreTrigger | WebhookTrigger | ManualTrigger;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpCapture {
  name: string;
  /** A JSON path into the response: $.a.b, $.items[0].id */
  path: string;
}

export interface HttpAction {
  kind: "http";
  method: HttpMethod;
  /** https only; a template may fill path and query, never the host. */
  url: string;
  /** name → template; {{secret.NAME}} is allowed here only. */
  headers: Record<string, string>;
  body?: string;
  content_type: "application/json" | "text/plain";
  timeout_seconds: number;
  /** Status codes counted as success: "2xx", or a list of codes and classes. */
  success: Array<number | "2xx" | "3xx" | "4xx" | "5xx">;
  capture: HttpCapture[];
  sign: boolean;
}

export interface RelayAction {
  kind: "relay";
  /** rly_… or "latest". */
  relay: string;
  text?: string;
}

export interface AgentAction {
  kind: "agent";
  prompt: string;
  channel?: string;
  thread: "new" | "per_job";
  output?: { store: string; key: string };
  max_steps?: number;
  max_minutes: number;
  /** An ask-first call waits this long for a person; then it is denied (design §7). */
  approval_timeout_minutes: number;
}

export type JobAction = HttpAction | RelayAction | AgentAction;

export interface JobRetry {
  attempts: number;
  backoff_seconds: number;
}

export interface JobPolicy {
  overlap: "skip" | "queue" | "allow";
  retry: "none" | JobRetry;
  catch_up: "latest" | "none" | "all";
  /** Minutes. */
  catch_up_window: number;
  max_chain: number;
  pause_after_failures: number;
  dry_run: boolean;
}

/** What is stored in agent_jobs.spec: the job's behaviour, without identity. */
export interface JobSpec {
  triggers: JobTrigger[];
  action: JobAction;
  policy: JobPolicy;
  params: Record<string, unknown>;
}

export type JobFireReason = "cron" | "once" | "prompt" | "store" | "webhook" | "manual" | "catch_up";

export type JobFireOutcome =
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "skipped_overlap"
  | "skipped_quota"
  | "skipped_paused"
  | "dry_run"
  | "relay_closed"
  | "denied";

export interface JobEventFact {
  kind: "store" | "prompt" | "webhook";
  [k: string]: unknown;
}

/** A job as the API returns it (JB-4). A viewer's spec hides bodies, header values and prompts. */
export interface Job {
  /** job_… */
  id: string;
  /** The agent: prj_… */
  projectId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  tz: string;
  spec: JobSpec;
  specVersion: number;
  /** Secret names only, never values; who set one and when is shown to editors only. */
  secrets: Array<{ name: string; setBy?: string; setAt?: string }>;
  nextAt: string | null;
  lastFireAt: string | null;
  lastOutcome: JobFireOutcome | null;
  pausedReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** One fire as the API returns it; a viewer sees no events, response or captured values. */
export interface JobFire {
  /** jf_… */
  id: string;
  jobId: string;
  reason: JobFireReason;
  slot: string;
  labels: string[];
  events: JobEventFact[];
  dryRun: boolean;
  outcome: JobFireOutcome;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  httpStatus: number | null;
  durationMs: number | null;
  responseExcerpt: string | null;
  captured: Record<string, unknown> | null;
  /** The agent run (run_…) a job that runs the agent started; its trace is GET /v1/organizations/{org}/runs/{run}. */
  runId: string | null;
  error: string | null;
  /** Who asked, for Run now: user:<id>, mcp:… ; null for a schedule. */
  by: string | null;
}

/**
 * A webhook trigger's URL and signing secret (JB-10, design §2.3). `secret`
 * is set only in the answer of the save that made the trigger, or of a
 * rotation; it is never returned again.
 */
export interface JobWebhookSecret {
  /** jt_… */
  trigger: string;
  /** https://<api-edge>/v1/hooks/jobs/<job_…>/<jt_…> */
  url: string;
  secret: string | null;
}

/** POST …/jobs/{job}/triggers/{jt}:rotate — the old secret works until previousValidUntil. */
export interface JobWebhookRotation extends JobWebhookSecret {
  secret: string;
  previousValidUntil: string | null;
}

/** A create or change answer: the job, and the secrets of the webhook triggers it made. */
export type JobSaved = Job & { webhooks?: JobWebhookSecret[]; webhooksError?: string };

export interface CreateJobRequest {
  name: string;
  description?: string;
  enabled?: boolean;
  tz?: string;
  triggers: JobTrigger[];
  action: Partial<JobAction> & { kind: JobAction["kind"] };
  policy?: Partial<JobPolicy>;
  params?: Record<string, unknown>;
}

export type UpdateJobRequest = Partial<CreateJobRequest>;

export interface RunJobRequest {
  params?: Record<string, unknown>;
  dry_run?: boolean;
}

export interface JobPreview {
  tz: string;
  /** The next five fire times, UTC and local, with the labels due. */
  next: Array<{ at: string; local: string; labels: string[] }>;
  /** The request a sample fire would send; secrets as ‹secret NAME›. Null for a viewer or a non-http action. */
  request: { method: string; url: string; headers: Record<string, string>; body: string | null } | null;
  /** The secret names the action's headers use. */
  secrets: string[];
  /** Why the sample request could not be rendered (a template error), if it could not. */
  error?: string;
}

/** The plan's job limits (design §8); null = no limit. */
export interface JobPlanLimits {
  jobsPerAgent: number | null;
  minIntervalMinutes: number | null;
  firesMonthly: number | null;
  agentRuns: boolean;
}

/** A job secret as the API shows it: never its value. */
export interface JobSecret {
  name: string;
  setBy: string;
  setAt: string;
}

/** What Run now answers: the fire it started or recorded. */
export interface JobRunResult {
  fire: { id: string; jobId: string; reason: JobFireReason; slot: string; labels: string[]; dryRun: boolean; outcome: JobFireOutcome; error: string | null } | null;
}

/** The plan entitlements jobs read (design §8). null = no limit. */
export const JOB_ENTITLEMENTS = {
  jobsPerAgent: "limit.jobs_per_agent",
  minIntervalMinutes: "limit.job_min_interval_minutes",
  firesMonthly: "limit.job_fires_monthly",
  agentRuns: "limit.job_agent_runs",
} as const;
