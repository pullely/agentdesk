export interface Env {
  ENVIRONMENT: string;
  /** This Worker's public host: the MCP endpoint clients connect to. */
  PUBLIC_HOST?: string;
  /** The console, where a person consents to an MCP client (AD-21). */
  CONSOLE_URL?: string;
  PLATFORM_DB?: D1Database;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  /** Vault key-encryption keys (the agent's Slack token). */
  VAULT_KEK_V1?: string;
  VAULT_KEK_V2?: string;
  /** TEST ONLY — where the Slack Web API is. */
  SLACK_API_URL?: string;
}
