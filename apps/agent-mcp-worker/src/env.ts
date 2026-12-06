export interface Env {
  ENVIRONMENT: string;
  /** This Worker's public host: the MCP endpoint clients connect to. */
  PUBLIC_HOST?: string;
  /** The console, where a person consents to an MCP client (AD-21). */
  CONSOLE_URL?: string;
  PLATFORM_DB?: D1Database;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  /** agent-runtime-worker: agent_ask and the agent's own tools (AD-22). */
  AGENT_RUNTIME?: Fetcher;
  /** bots-worker and slack-gateway-worker: the builder tools, as the connecting person (AD-38). */
  BOTS_WORKER?: Fetcher;
  SLACK_GATEWAY_WORKER?: Fetcher;
  /** Vault key-encryption keys (the agent's Slack token). */
  VAULT_KEK_V1?: string;
  VAULT_KEK_V2?: string;
  /** The public API origin (api-edge): where an agent's generated avatar is served (AD-48). */
  PUBLIC_API_ORIGIN?: string;
  /** TEST ONLY — where the Slack Web API is. */
  SLACK_API_URL?: string;
}
