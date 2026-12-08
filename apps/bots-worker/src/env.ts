export interface Env {
  ENVIRONMENT: string;
  PLATFORM_DB?: D1Database;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  /** projects-worker: an agent's hidden project is created and archived there (AD-14). */
  PROJECTS_WORKER?: Fetcher;
  /** agent-runtime-worker: runs the playground on the draft config (AD-4). */
  AGENT_RUNTIME?: Fetcher;
  /** billing-worker: an agent's datastore limits (DS-3). */
  BILLING_WORKER?: Fetcher;
  /** jobs-worker: an agent's AgentJobs DO and the job secret door (JB-4). */
  JOBS_WORKER?: Fetcher;
  /** The public API origin (api-edge), for an uploaded avatar's public URL (AD-48). */
  PUBLIC_API_ORIGIN?: string;
}
