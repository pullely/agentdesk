export interface Env {
  ENVIRONMENT: string;
  PLATFORM_DB?: D1Database;
  /** Workers AI — the default model provider. */
  AI?: Ai;
  /** One ThreadAgent per org:project:team:channel:thread_ts. */
  THREAD_AGENT?: DurableObjectNamespace;
  /** One AgentStore per agent (org_id:project_id): the agent's datastore (DS-2). */
  AGENT_STORE?: DurableObjectNamespace;
  /** jobs-worker: a store write is an event for the agent's store jobs (agentdesk-agent-jobs JB-9). */
  JOBS_WORKER?: Fetcher;
  /** connectors-worker: MCP tool discovery and calls (AD-6). */
  CONNECTORS_WORKER?: Fetcher;
  /** The AI Gateway every model call goes through (agentdesk-<env>). */
  AI_GATEWAY_ID?: string;
  /** Vault key-encryption keys (base64, 32 bytes). */
  VAULT_KEK_V1?: string;
  VAULT_KEK_V2?: string;
  /** The public API origin (api-edge): where an agent's generated avatar is served (AD-48). */
  PUBLIC_API_ORIGIN?: string;
  /** TEST ONLY — where the Slack Web API is. */
  SLACK_API_URL?: string;
}
