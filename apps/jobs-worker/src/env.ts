export interface Env {
  ENVIRONMENT: string;
  PLATFORM_DB?: D1Database;
  /** One AgentJobs per agent (org_id:project_id): its schedule, slots and leases (JB-3). */
  AGENT_JOBS?: DurableObjectNamespace;
  /** agent-runtime-worker: a job's agent action runs there (JB-11). */
  AGENT_RUNTIME?: Fetcher;
  /** The public API origin (api-edge): inbound webhook URLs (JB-10). */
  PUBLIC_API_ORIGIN?: string;
  /** The console: links to a fire in notices and templates (console.fire_url). */
  CONSOLE_URL?: string;
  /** Runtime secret: the vault key a job's secrets are sealed with (JB-4). */
  VAULT_KEK_V1?: string;
  /** TEST ONLY — where the Slack Web API is (failure notices, JB-8). */
  SLACK_API_URL?: string;
}
