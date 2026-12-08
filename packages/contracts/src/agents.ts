// agentdesk (agentdesk-agent-bots): the wire types of the bot platform —
// bots-worker, config-worker's model keys, connectors-worker, slack-gateway-
// worker and the runs the runtime records. Ids are public ids:
// prj_ (bot = project), bcv_ (config version), lpk_ (model key),
// mcs_ (MCP server), run_ (run).

export type ModelKeyProvider = "openai" | "anthropic" | "google" | "openai-compatible" | "exa";

export interface ModelKey {
  id: string;
  provider: ModelKeyProvider;
  label: string;
  baseUrl: string | null;
  last4: string;
  status: "unverified" | "valid" | "invalid";
  lastVerifiedAt: string | null;
  createdAt: string;
}

export interface CreateModelKeyRequest {
  provider: ModelKeyProvider;
  label?: string;
  /** Posted once, never returned. */
  key: string;
  baseUrl?: string;
}

export interface BotProfile {
  projectId: string;
  displayName: string;
  description: string | null;
  avatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BotParams {
  temperature?: number;
  maxSteps?: number;
  maxOutputTokens?: number;
}

export type GrantMode = "allow" | "approve" | "deny";

export interface ToolGrant {
  /** An MCP server id (mcs_…), or "builtin". */
  serverId: string;
  /** A tool name, or "*". */
  toolName: string;
  mode: GrantMode;
  argConstraints?: Record<string, string> | null;
}

export interface BotConfigVersion {
  id: string;
  version: number;
  status: "draft" | "published" | "superseded";
  systemPrompt: string;
  modelRef: string;
  providerKeyId: string | null;
  params: BotParams;
  toolGrants: ToolGrant[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  /** "mcp:<client>" while the draft's last edit came over MCP (AD-38). */
  editedVia?: string | null;
}

export interface Bot {
  profile: BotProfile | null;
  draft: BotConfigVersion | null;
  published: BotConfigVersion | null;
}

export interface UpdateDraftRequest {
  systemPrompt?: string;
  modelRef?: string;
  providerKeyId?: string | null;
  params?: BotParams;
}

export interface PlaygroundRequest {
  messages: { role: "user" | "assistant"; content: string }[];
}

export interface RunStep {
  seq: number;
  kind: "llm" | "tool" | "approval";
  tool: string | null;
  policyDecision: "allow" | "deny" | "approve" | null;
  durationMs: number | null;
  io: unknown;
}

export interface AgentRun {
  id: string;
  projectId: string;
  configVersionId: string | null;
  env: string;
  /** job: an unattended run a job started (JB-11). */
  source: "slack" | "playground" | "api" | "job";
  channelId: string | null;
  threadTs: string | null;
  model: string | null;
  /** timed_out: a job run stopped at its time limit (JB-11). */
  status: "running" | "completed" | "failed" | "suspended" | "timed_out";
  tokensIn: number;
  tokensOut: number;
  latencyMs: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The job fire (jf_…) that started this run; null unless source is job. */
  jobFireId?: string | null;
  steps?: RunStep[];
}

export interface PlaygroundResponse {
  reply: string;
  run: AgentRun;
}

export interface McpServer {
  id: string;
  name: string;
  url: string;
  transport: "streamable-http" | "sse";
  authType: "none" | "bearer" | "oauth" | "user-oauth";
  status: "active" | "error" | "disabled";
  tools: { name: string; description: string }[];
  /** OAuth connectors: an admin has completed the authorization (AD-9). */
  authorized?: boolean;
  toolsSyncedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface CreateMcpServerRequest {
  name: string;
  url: string;
  /**
   * none | bearer (a pasted token) | oauth (one org authorization) |
   * user-oauth (each Slack user connects their own account; AD-9).
   */
  authType: "none" | "bearer" | "oauth" | "user-oauth";
  /** For bearer: posted once, never returned. */
  token?: string;
  /** For OAuth: where the admin's browser returns after authorizing (a console URL). */
  returnTo?: string;
}

/** An OAuth connector is created waiting; send the admin's browser here. */
export type CreatedMcpServer = McpServer & { authorizeUrl?: string };

/** An agent's own Slack app (AD-17). */
export interface AgentSlackApp {
  /** The generated manifest (paste it in Slack, or let agentdesk create the app). */
  manifest: Record<string, unknown>;
  /** Slack's "create from manifest" link with the manifest prefilled. */
  createUrl: string;
  app: { apiAppId: string; createdVia: "config_token" | "manual"; createdAt: string; installs: SlackInstallation[] } | null;
  /** Present right after creating or registering: install it in a workspace. */
  installUrl?: string;
}

/** Agents over MCP (AD-20). */
export type McpCapabilityName = "slack.read" | "slack.post" | "agent.ask" | "tools.use" | "store.read" | "store.write" | "jobs.read" | "jobs.write" | "jobs.run";
export type McpCapabilityMode = "off" | "allow" | "approve";
export interface AgentMcpClient {
  id: string;
  name: string;
  kind: "key" | "oauth";
  grantedBy: string;
  allAgents: boolean;
  /** May also create agents and edit drafts for its person (AD-38). */
  builder?: boolean;
  /** SR-4: may create agents without asking (granted by an org admin). */
  createFreely?: boolean;
  agents: string[];
  keyPrefix: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}
export interface AgentMcpApproval {
  id: string;
  client: string;
  clientName: string | null;
  tool: string;
  input: Record<string, unknown>;
  requestedAt: string;
}
/** SR-8: a Claude session's thread in Slack, as an agent. */
export interface AgentRelay {
  id: string;
  title: string;
  status: "open" | "paused" | "stopped" | "ended";
  statusLine: string | null;
  agent: string;
  agentName: string | null;
  client: string;
  clientName: string | null;
  teamId: string;
  channelId: string;
  threadTs: string;
  openQuestions: number;
  /** The session handed over to scheduled checks (waiting a while). */
  waiting: boolean;
  lastActivityAt: string;
  createdAt: string;
}

/** SR-4: a request that belongs to the org (creating an agent), decided by the connector or an admin. */
export type OrgMcpApproval = AgentMcpApproval;
export interface AgentMcp {
  endpoint: string;
  capabilities: Record<McpCapabilityName, McpCapabilityMode>;
  clients: AgentMcpClient[];
  approvals: AgentMcpApproval[];
}

export interface SlackInstallation {
  teamId: string;
  teamName: string | null;
  mode: "shared" | "byo";
  botUserId: string | null;
  status: "active" | "revoked";
  createdAt: string;
}

/** SR-2: a Slack account linked to an agentdesk person. */
export interface SlackPersonLink {
  teamId: string;
  slackUserId: string;
  /** The person's subject id (usr_…). */
  person: string;
  linkedAt: string;
  /** The signed-in person's own link (in the admin list only). */
  you?: boolean;
}

/** SR-2: the org's private management channel, where admins approve requests. */
export interface SlackManagementChannel {
  teamId: string;
  channelId: string;
  name: string | null;
  createdByApp: boolean;
  updatedAt: string;
}

export interface SlackAdmin {
  managementChannel: SlackManagementChannel | null;
  /** The shared app lacks groups:write in every workspace: reinstall to make the channel. */
  needsReinstall: boolean;
  isAdmin: boolean;
  /** An admin sees every link; anyone else sees their own. */
  links: SlackPersonLink[];
}

export interface SlackLinkTicket {
  org: string;
  teamId: string;
  teamName: string | null;
  slackUserId: string;
  expiresAt: string;
}

export interface SlackBinding {
  teamId: string;
  /** "" = the bot's DMs. */
  channelId: string;
  /** Which version this channel runs (AD-14). */
  runs: "draft" | "published";
  trigger: "mention" | "all" | "command" | "dm" | "relay";
  commandSlug: string | null;
}

/** An agent: a bot backed by a hidden project (AD-14). `id` is the project's public id. */
export interface AgentSummary {
  id: string;
  name: string;
  avatarUrl: string | null;
  description: string | null;
  status: "draft" | "live";
  draftVersion: number | null;
  publishedVersion: number | null;
  hasUnpublishedChanges: boolean;
  channels: SlackBinding[];
  toolsGranted: number;
  runsThisWeek: number;
  createdAt: string;
}

export interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  tools: string;
}

export interface CreateAgentRequest {
  name: string;
  template?: string;
  channel?: { teamId: string; channelId?: string; trigger: "mention" | "all" | "dm" | "command"; commandSlug?: string };
}

// ── agentdesk-agent-datastore (DS-3): an agent's datastore ──

/** A store in an agent's datastore: the catalog row, with a usage summary ≤ 1 minute behind. */
export interface DatastoreStore {
  name: string;
  description: string | null;
  itemCount: number;
  bytes: number;
  usageSyncedAt: string | null;
  /** The store's JSON Schema (draft 2020-12), checked on every write (DS-9); null for none. Absent before DS-9. */
  schema?: unknown;
  /** Goes up on every schema change; 0 before the first. */
  schemaVersion?: number;
  createdAt: string;
  updatedAt: string;
}

/** What setting a schema found among the store's live items (DS-9): they stay; only new writes are checked. */
export interface DatastoreSchemaCheck {
  checked: number;
  failing: number;
  /** Up to 10 items that do not fit, with their first error. */
  examples: Array<{ key: string; path: string; message: string }>;
}

/** One item: a key, a JSON value, its version and who wrote it last. */
export interface DatastoreItem<T = unknown> {
  store: string;
  key: string;
  value: T;
  version: number;
  updatedAt: string;
  /** run:<id> (an agent turn), mcp:<client> (a relay or session) or user:<id> (a person). */
  updatedBy: string;
  expiresAt: string | null;
}

export interface DatastoreWriteResult<T = unknown> {
  item: DatastoreItem<T>;
  created: boolean;
}

export type DatastoreWhereOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "exists" | "in";
export interface DatastoreWhere {
  path: string;
  op: DatastoreWhereOp;
  value?: unknown;
}
