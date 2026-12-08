export interface Env {
  ENVIRONMENT: string;
  /** This Worker's public host (Slack's request URLs and the OAuth redirect). */
  PUBLIC_HOST?: string;
  /** The console: where a person confirms a Slack link (SR-2) and reviews an approval. */
  CONSOLE_URL?: string;
  PLATFORM_DB?: D1Database;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  /** agent-runtime-worker: POST /internal/turn → the thread's ThreadAgent. */
  AGENT_RUNTIME?: Fetcher;
  /** agent-mcp-worker's McpApprovals entrypoint: decide an MCP approval from a card (SR-3). */
  AGENT_MCP_APPROVALS?: {
    decide(input: { orgId: string; approvalId: string; approved: boolean; personSubject: string }): Promise<{ ok: true; status: "approved" | "denied"; result?: unknown } | { ok: false; code: string; message: string }>;
  };
  /** jobs-worker: an answered prompt is an event for the agent's jobs (agentdesk-agent-jobs JB-9). */
  JOBS_WORKER?: Fetcher;
  /** billing-worker: the org's plan limits (AD-19). */
  BILLING_WORKER?: Fetcher;
  /** The shared app (runtime secrets, set once the app exists in Slack). */
  SLACK_APP_ID?: string;
  SLACK_SIGNING_SECRET?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  /** Signs the install flow's state; generated on first deploy. */
  OAUTH_STATE_SECRET?: string;
  /** Vault key-encryption keys. */
  VAULT_KEK_V1?: string;
  VAULT_KEK_V2?: string;
  /** TEST ONLY — where the Slack Web API is. */
  SLACK_API_URL?: string;
}
