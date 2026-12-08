import type {
  CreateJobRequest,
  Job,
  JobFire,
  JobPlanLimits,
  JobPreview,
  JobRunResult,
  JobSecret,
  RunJobRequest,
  UpdateJobRequest,
} from "@saas/contracts/jobs";

import type { RequestOptions, Transport } from "./transport.js";

// agentdesk-agent-jobs (JB-4): an agent's jobs — triggers plus one action,
// run by agentdesk on a schedule or on demand. A change may say which version
// of the job it expects (`ifVersion`, the job's specVersion): a mismatch
// throws 412 `precondition_failed`. Secrets are write-only: set or remove
// them by name; no call returns a value.

const base = (orgId: string, projectId: string) =>
  `/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/jobs`;
const jobPath = (orgId: string, projectId: string, jobId: string) => `${base(orgId, projectId)}/${encodeURIComponent(jobId)}`;

export interface JobsOverview {
  jobs: Job[];
  /** May the caller change, run and set secrets (bot.config.write)? */
  canWrite: boolean;
  /** The plan's limits; null when the server did not say. */
  limits: JobPlanLimits | null;
}

export interface JobWriteOptions extends RequestOptions {
  /** The job's specVersion the change is made against (If-Match). */
  ifVersion?: number;
}

export interface FiresOptions extends RequestOptions {
  /** 1–200, default 50. */
  limit?: number;
  /** A fire's startedAt: older fires only (the page cursor). */
  before?: string;
}

function writeOptions(opts: JobWriteOptions): RequestOptions {
  const { ifVersion, ...rest } = opts;
  if (ifVersion === undefined) return rest;
  return { ...rest, headers: { ...(rest.headers ?? {}), "if-match": String(ifVersion) } };
}

export class JobsClient {
  constructor(private readonly transport: Transport) {}

  /** The agent's jobs, whether the caller may change them, and the plan's limits. */
  async overview(orgId: string, projectId: string, opts: RequestOptions = {}): Promise<JobsOverview> {
    const { data, meta } = await this.transport.requestWithEnvelope<Job[]>({ method: "GET", path: base(orgId, projectId) }, opts);
    const m = meta as { canWrite?: boolean; limits?: JobPlanLimits };
    return { jobs: data, canWrite: m.canWrite === true, limits: m.limits ?? null };
  }
  list(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<Job[]>({ method: "GET", path: base(orgId, projectId) }, opts);
  }
  /**
   * Create a job. Refused with 403 `quota_exceeded` naming `limit.jobs_per_agent`
   * when the agent has its plan's jobs, and 422 when a schedule fires more often
   * than `limit.job_min_interval_minutes`.
   */
  create(orgId: string, projectId: string, body: CreateJobRequest, opts: RequestOptions = {}) {
    return this.transport.request<Job>({ method: "POST", path: base(orgId, projectId), body }, opts);
  }
  get(orgId: string, projectId: string, jobId: string, opts: RequestOptions = {}) {
    return this.transport.request<Job>({ method: "GET", path: jobPath(orgId, projectId, jobId) }, opts);
  }
  update(orgId: string, projectId: string, jobId: string, body: UpdateJobRequest, opts: JobWriteOptions = {}) {
    return this.transport.request<Job>({ method: "PATCH", path: jobPath(orgId, projectId, jobId), body }, writeOptions(opts));
  }
  delete(orgId: string, projectId: string, jobId: string, opts: JobWriteOptions = {}) {
    return this.transport.request<{ id: string; deleted: boolean }>({ method: "DELETE", path: jobPath(orgId, projectId, jobId) }, writeOptions(opts));
  }
  pause(orgId: string, projectId: string, jobId: string, opts: RequestOptions = {}) {
    return this.transport.request<Job>({ method: "POST", path: `${jobPath(orgId, projectId, jobId)}:pause` }, opts);
  }
  resume(orgId: string, projectId: string, jobId: string, opts: RequestOptions = {}) {
    return this.transport.request<Job>({ method: "POST", path: `${jobPath(orgId, projectId, jobId)}:resume` }, opts);
  }
  /** Run now, with params merged over the job's, or as a dry run. */
  run(orgId: string, projectId: string, jobId: string, body: RunJobRequest = {}, opts: RequestOptions = {}) {
    return this.transport.request<JobRunResult>({ method: "POST", path: `${jobPath(orgId, projectId, jobId)}:run`, body }, opts);
  }
  /** The next five fire times and the request a sample fire sends, secrets shown as ‹secret NAME›. */
  preview(orgId: string, projectId: string, jobId: string, body: { params?: Record<string, unknown> } = {}, opts: RequestOptions = {}) {
    return this.transport.request<JobPreview>({ method: "POST", path: `${jobPath(orgId, projectId, jobId)}:preview`, body }, opts);
  }
  /** The same for a job not saved yet: checks the spec and the plan's limits. */
  previewSpec(orgId: string, projectId: string, body: Omit<CreateJobRequest, "name"> & { name?: string }, opts: RequestOptions = {}) {
    return this.transport.request<JobPreview>({ method: "POST", path: `${base(orgId, projectId)}:preview`, body }, opts);
  }
  /** Set or replace a secret (headers only, as {{secret.NAME}}). The value is never returned. */
  setSecret(orgId: string, projectId: string, jobId: string, name: string, value: string, opts: RequestOptions = {}) {
    return this.transport.request<JobSecret>({ method: "PUT", path: `${jobPath(orgId, projectId, jobId)}/secrets/${encodeURIComponent(name)}`, body: { value } }, opts);
  }
  removeSecret(orgId: string, projectId: string, jobId: string, name: string, opts: RequestOptions = {}) {
    return this.transport.request<{ name: string; deleted: boolean }>({ method: "DELETE", path: `${jobPath(orgId, projectId, jobId)}/secrets/${encodeURIComponent(name)}` }, opts);
  }
  /** The job's fires, newest first; pass the last one's startedAt as `before` for the next page. */
  fires(orgId: string, projectId: string, jobId: string, opts: FiresOptions = {}) {
    const { limit, before, ...rest } = opts;
    return this.transport.request<JobFire[]>({ method: "GET", path: `${jobPath(orgId, projectId, jobId)}/fires`, query: { limit, before } }, rest);
  }
}
