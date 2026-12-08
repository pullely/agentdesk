import type { SqlExecutor, SqlRow } from "../d1/executor.js";
import { executeBatch } from "../d1/executor.js";

// The agents bounded context's repository (migration 200_agents_foundation).
// Every read and write is scoped by org_id; nothing here returns a secret's
// ciphertext except the vault reads, which only the vault module calls.

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const json = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string" || v === "") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

// ── Vault ──────────────────────────────────────────────────

export interface OrgKeyRow {
  orgId: string;
  dekWrapped: string;
  dekIv: string;
  kekVersion: number;
}

export type SecretPurpose = "llm_key" | "slack_bot_token" | "slack_signing_secret" | "mcp_token" | "mcp_oauth" | "tool_key";

export interface SecretRow {
  id: string;
  orgId: string;
  purpose: SecretPurpose;
  ciphertext: string;
  iv: string;
}

// ── Model keys ─────────────────────────────────────────────

export type ModelKeyProvider = "openai" | "anthropic" | "google" | "openai-compatible" | "exa";

export interface ModelKey {
  id: string;
  orgId: string;
  provider: ModelKeyProvider;
  label: string;
  baseUrl: string | null;
  secretId: string;
  last4: string;
  status: "unverified" | "valid" | "invalid";
  lastVerifiedAt: string | null;
  createdAt: string;
}

function mapModelKey(r: SqlRow): ModelKey {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    provider: r.provider as ModelKeyProvider,
    label: String(r.label),
    baseUrl: str(r.base_url),
    secretId: String(r.secret_id),
    last4: String(r.last4),
    status: r.status as ModelKey["status"],
    lastVerifiedAt: str(r.last_verified_at),
    createdAt: String(r.created_at),
  };
}

// ── Bots ───────────────────────────────────────────────────

export interface BotProfile {
  projectId: string;
  orgId: string;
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

export interface BotConfigVersion {
  id: string;
  orgId: string;
  projectId: string;
  version: number;
  status: "draft" | "published" | "superseded";
  systemPrompt: string;
  modelRef: string;
  providerKeyId: string | null;
  params: BotParams;
  toolGrants: GrantRow[];
  policyRef: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  /** "mcp:<client>" while the draft's last edit came over MCP (AD-38); null otherwise. */
  editedVia: string | null;
}

function mapProfile(r: SqlRow): BotProfile {
  return {
    projectId: String(r.project_id),
    orgId: String(r.org_id),
    displayName: String(r.display_name),
    description: str(r.description),
    avatarUrl: str(r.avatar_url),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapVersion(r: SqlRow): BotConfigVersion {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    projectId: String(r.project_id),
    version: Number(r.version),
    status: r.status as BotConfigVersion["status"],
    systemPrompt: String(r.system_prompt ?? ""),
    modelRef: String(r.model_ref),
    providerKeyId: str(r.provider_key_id),
    params: json<BotParams>(r.params_json, {}),
    toolGrants: json<GrantRow[]>(r.tool_grants_json, []),
    policyRef: String(r.policy_ref),
    createdBy: str(r.created_by),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    publishedAt: str(r.published_at),
    editedVia: str(r.edited_via),
  };
}

export interface DraftInput {
  systemPrompt?: string;
  modelRef?: string;
  providerKeyId?: string | null;
  params?: BotParams;
  /** Who made this edit: "mcp:<client>" over MCP, null (the default) in the console. */
  editedVia?: string | null;
}

// ── Slack ──────────────────────────────────────────────────

export interface SlackInstallation {
  apiAppId: string;
  teamId: string;
  orgId: string;
  enterpriseId: string | null;
  teamName: string | null;
  mode: "shared" | "byo";
  projectId: string | null;
  botUserId: string | null;
  botTokenSecretId: string | null;
  signingSecretId: string | null;
  scopes: string | null;
  status: "active" | "revoked";
  createdAt: string;
}

function mapInstallation(r: SqlRow): SlackInstallation {
  return {
    apiAppId: String(r.api_app_id),
    teamId: String(r.team_id),
    orgId: String(r.org_id),
    enterpriseId: str(r.enterprise_id),
    teamName: str(r.team_name),
    mode: r.mode as SlackInstallation["mode"],
    projectId: str(r.project_id),
    botUserId: str(r.bot_user_id),
    botTokenSecretId: str(r.bot_token_secret_id),
    signingSecretId: str(r.signing_secret_id),
    scopes: str(r.scopes),
    status: r.status as SlackInstallation["status"],
    createdAt: String(r.created_at),
  };
}

/** "relay" (SR-5): present in the channel for a relay, never answering by itself. */
export type BindingTrigger = "mention" | "all" | "command" | "dm" | "relay";

export interface SlackBinding {
  id: string;
  orgId: string;
  teamId: string;
  channelId: string;
  projectId: string;
  /** Which version this channel runs (AD-14). */
  runs: "draft" | "published";
  /** Deprecated mirror of `runs` (draft ↔ stage, published ↔ prod). */
  env: "stage" | "prod";
  trigger: BindingTrigger;
  commandSlug: string | null;
}

function mapBinding(r: SqlRow): SlackBinding {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    teamId: String(r.team_id),
    channelId: String(r.channel_id ?? ""),
    projectId: String(r.project_id),
    runs: (r.runs as SlackBinding["runs"]) ?? (r.env === "stage" ? "draft" : "published"),
    env: r.env as SlackBinding["env"],
    trigger: r.trigger as BindingTrigger,
    commandSlug: str(r.command_slug),
  };
}

// ── Connectors ─────────────────────────────────────────────

export interface CachedTool {
  name: string;
  description: string;
  inputSchema: unknown;
  descriptionHash: string;
}

export interface ConnectorServer {
  id: string;
  orgId: string;
  name: string;
  url: string;
  transport: "streamable-http" | "sse";
  authType: "none" | "bearer" | "oauth" | "user-oauth";
  secretId: string | null;
  status: "active" | "error" | "disabled";
  tools: CachedTool[];
  toolsSyncedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

function mapServer(r: SqlRow): ConnectorServer {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    name: String(r.name),
    url: String(r.url),
    transport: r.transport as ConnectorServer["transport"],
    authType: r.auth_type as ConnectorServer["authType"],
    secretId: str(r.secret_id),
    status: r.status as ConnectorServer["status"],
    tools: json<CachedTool[]>(r.tools_cache_json, []),
    toolsSyncedAt: str(r.tools_synced_at),
    lastError: str(r.last_error),
    createdAt: String(r.created_at),
  };
}

/** The client agentdesk registered with a connector's authorization server (AD-9). */
export interface OAuthClient {
  serverId: string;
  orgId: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecretId: string | null;
  scope: string | null;
  resource: string;
}

/** An OAuth authorization in flight, named by its random state. */
export interface OAuthPending {
  state: string;
  orgId: string;
  serverId: string;
  slackUserId: string | null;
  codeVerifier: string;
  returnTo: string | null;
  createdBy: string | null;
  expiresAt: number;
}

/** An agent's own Slack app (AD-17); its installs are slack_installations rows with mode byo. */
export interface SlackAgentApp {
  apiAppId: string;
  orgId: string;
  projectId: string;
  clientId: string;
  clientSecretId: string;
  signingSecretId: string;
  createdVia: "config_token" | "manual";
  createdAt: string;
}

function mapAgentApp(r: SqlRow): SlackAgentApp {
  return {
    apiAppId: String(r.api_app_id),
    orgId: String(r.org_id),
    projectId: String(r.project_id),
    clientId: String(r.client_id),
    clientSecretId: String(r.client_secret_id),
    signingSecretId: String(r.signing_secret_id),
    createdVia: r.created_via as SlackAgentApp["createdVia"],
    createdAt: String(r.created_at),
  };
}

export interface GrantRow {
  serverId: string;
  toolName: string;
  mode: "allow" | "approve" | "deny";
  argConstraints?: Record<string, string> | null;
  descriptionHash?: string | null;
}

function mapGrant(r: SqlRow): GrantRow {
  return {
    serverId: String(r.server_id),
    toolName: String(r.tool_name),
    mode: r.mode as GrantRow["mode"],
    argConstraints: json<Record<string, string> | null>(r.arg_constraints_json, null),
    descriptionHash: str(r.description_hash),
  };
}

// ── Runs ───────────────────────────────────────────────────

export interface AgentRun {
  id: string;
  orgId: string;
  projectId: string;
  configVersionId: string | null;
  env: string;
  source: "slack" | "playground" | "api" | "job";
  teamId: string | null;
  channelId: string | null;
  threadTs: string | null;
  slackUserId: string | null;
  model: string | null;
  status: "running" | "completed" | "failed" | "suspended" | "timed_out";
  tokensIn: number;
  tokensOut: number;
  costMicros: number;
  latencyMs: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The job fire that started it (source job), else null. */
  jobFireId: string | null;
}

export interface AgentRunStep {
  seq: number;
  kind: "llm" | "tool" | "approval";
  tool: string | null;
  policyDecision: "allow" | "deny" | "approve" | null;
  durationMs: number | null;
  io: unknown;
}

function mapRun(r: SqlRow): AgentRun {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    projectId: String(r.project_id),
    configVersionId: str(r.config_version_id),
    env: String(r.env),
    source: r.source as AgentRun["source"],
    teamId: str(r.team_id),
    channelId: str(r.channel_id),
    threadTs: str(r.thread_ts),
    slackUserId: str(r.slack_user_id),
    model: str(r.model),
    status: r.status as AgentRun["status"],
    tokensIn: Number(r.tokens_in ?? 0),
    tokensOut: Number(r.tokens_out ?? 0),
    costMicros: Number(r.cost_micros ?? 0),
    latencyMs: r.latency_ms === null || r.latency_ms === undefined ? null : Number(r.latency_ms),
    error: str(r.error),
    startedAt: String(r.started_at),
    finishedAt: str(r.finished_at),
    jobFireId: str(r.job_fire_id),
  };
}

export interface StartRunInput {
  orgId: string;
  projectId: string;
  configVersionId: string | null;
  env: string;
  source: AgentRun["source"];
  teamId?: string | null;
  channelId?: string | null;
  threadTs?: string | null;
  slackUserId?: string | null;
  model?: string | null;
  /** The job fire that started this run (source job, JB-11). */
  jobFireId?: string | null;
}

export interface FinishRunInput {
  status: "completed" | "failed" | "suspended" | "timed_out";
  tokensIn: number;
  tokensOut: number;
  costMicros?: number;
  latencyMs: number;
  error?: string | null;
  steps: Omit<AgentRunStep, "seq">[];
}

export function createAgentsRepository(db: SqlExecutor) {
  return {
    // ── projects (the baseline's; a bot is a project) ──────
    async projectInOrg(orgId: string, projectId: string): Promise<{ id: string; name: string; slug: string } | null> {
      const { rows } = await db.execute(`SELECT id, name, slug FROM projects_projects WHERE org_id = $1 AND id = $2 AND status = 'active'`, [orgId, projectId]);
      const r = rows[0];
      return r ? { id: String(r.id), name: String(r.name), slug: String(r.slug) } : null;
    },

    /** Every active agent (project) of the org, with its profile and version state. */
    async listAgents(orgId: string): Promise<{ projectId: string; name: string; slug: string; displayName: string | null; avatarUrl: string | null; description: string | null; draftVersion: number | null; publishedVersion: number | null; createdAt: string }[]> {
      const { rows } = await db.execute(
        `SELECT p.id, p.name, p.slug, p.created_at, b.display_name, b.avatar_url, b.description,
                (SELECT version FROM bots_config_versions v WHERE v.project_id = p.id AND v.status = 'draft') AS draft_version,
                (SELECT version FROM bots_config_versions v WHERE v.project_id = p.id AND v.status = 'published') AS published_version
           FROM projects_projects p LEFT JOIN bots_profiles b ON b.project_id = p.id
          WHERE p.org_id = $1 AND p.status = 'active'
          ORDER BY p.created_at DESC`,
        [orgId],
      );
      return rows.map((r) => ({
        projectId: String(r.id),
        name: String(r.name),
        slug: String(r.slug),
        displayName: str(r.display_name),
        avatarUrl: str(r.avatar_url),
        description: str(r.description),
        draftVersion: r.draft_version === null || r.draft_version === undefined ? null : Number(r.draft_version),
        publishedVersion: r.published_version === null || r.published_version === undefined ? null : Number(r.published_version),
        createdAt: String(r.created_at),
      }));
    },
    async runsSince(orgId: string, since: string): Promise<Record<string, number>> {
      const { rows } = await db.execute(`SELECT project_id, COUNT(*) AS n FROM agent_runs WHERE org_id = $1 AND started_at >= $2 GROUP BY project_id`, [orgId, since]);
      return Object.fromEntries(rows.map((r) => [String(r.project_id), Number(r.n)]));
    },
    /** An org's agent usage since `since`: every run, and tokens on Workers AI (BYOK is the customer's own bill). */
    async usageSince(orgId: string, since: string): Promise<{ runs: number; workersAiTokens: number }> {
      const { rows } = await db.execute(
        `SELECT COUNT(*) AS runs, COALESCE(SUM(CASE WHEN model LIKE 'workers-ai%' THEN tokens_in + tokens_out ELSE 0 END), 0) AS tokens FROM agent_runs WHERE org_id = $1 AND started_at >= $2`,
        [orgId, since],
      );
      return { runs: Number(rows[0]?.runs ?? 0), workersAiTokens: Number(rows[0]?.tokens ?? 0) };
    },
    /** Record that this person was told about the limit this month; true the first time only. */
    async markQuotaNotice(orgId: string, period: string, slackUserId: string, limitKey: string): Promise<boolean> {
      const { rows } = await db.execute(
        `INSERT INTO agents_quota_notices (org_id, period, slack_user_id, limit_key) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING org_id`,
        [orgId, period, slackUserId, limitKey],
      );
      return rows.length > 0;
    },
    async removeBindings(orgId: string, projectId: string): Promise<void> {
      await db.execute(`DELETE FROM slack_bindings WHERE org_id = $1 AND project_id = $2`, [orgId, projectId]);
    },

    // ── vault rows ─────────────────────────────────────────
    async getOrgKey(orgId: string): Promise<OrgKeyRow | null> {
      const { rows } = await db.execute(`SELECT org_id, dek_wrapped, dek_iv, kek_version FROM vault_org_keys WHERE org_id = $1`, [orgId]);
      const r = rows[0];
      return r ? { orgId: String(r.org_id), dekWrapped: String(r.dek_wrapped), dekIv: String(r.dek_iv), kekVersion: Number(r.kek_version) } : null;
    },
    /** Insert-if-absent; returns the row that won (a concurrent writer may). */
    async insertOrgKey(row: OrgKeyRow): Promise<OrgKeyRow> {
      await db.execute(
        `INSERT INTO vault_org_keys (org_id, dek_wrapped, dek_iv, kek_version) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id) DO NOTHING`,
        [row.orgId, row.dekWrapped, row.dekIv, row.kekVersion],
      );
      return (await this.getOrgKey(row.orgId)) ?? row;
    },
    async insertSecret(row: Omit<SecretRow, "id">): Promise<string> {
      const id = uuid();
      await db.execute(`INSERT INTO vault_secrets (id, org_id, purpose, ciphertext, iv) VALUES ($1, $2, $3, $4, $5)`, [
        id,
        row.orgId,
        row.purpose,
        row.ciphertext,
        row.iv,
      ]);
      return id;
    },
    async getSecret(orgId: string, id: string): Promise<SecretRow | null> {
      const { rows } = await db.execute(`SELECT id, org_id, purpose, ciphertext, iv FROM vault_secrets WHERE org_id = $1 AND id = $2`, [orgId, id]);
      const r = rows[0];
      return r
        ? { id: String(r.id), orgId: String(r.org_id), purpose: r.purpose as SecretPurpose, ciphertext: String(r.ciphertext), iv: String(r.iv) }
        : null;
    },
    async deleteSecret(orgId: string, id: string): Promise<void> {
      await db.execute(`DELETE FROM vault_secrets WHERE org_id = $1 AND id = $2`, [orgId, id]);
    },

    // ── model keys ─────────────────────────────────────────
    async listModelKeys(orgId: string): Promise<ModelKey[]> {
      const { rows } = await db.execute(`SELECT * FROM llm_provider_keys WHERE org_id = $1 ORDER BY created_at DESC, id DESC`, [orgId]);
      return rows.map(mapModelKey);
    },
    async getModelKey(orgId: string, id: string): Promise<ModelKey | null> {
      const { rows } = await db.execute(`SELECT * FROM llm_provider_keys WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? mapModelKey(rows[0]) : null;
    },
    async insertModelKey(input: Omit<ModelKey, "id" | "createdAt" | "lastVerifiedAt"> & { createdBy?: string | null; lastVerifiedAt?: string | null }): Promise<ModelKey> {
      const id = uuid();
      await db.execute(
        `INSERT INTO llm_provider_keys (id, org_id, provider, label, base_url, secret_id, last4, status, last_verified_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, input.orgId, input.provider, input.label, input.baseUrl, input.secretId, input.last4, input.status, input.lastVerifiedAt ?? null, input.createdBy ?? null],
      );
      return (await this.getModelKey(input.orgId, id))!;
    },
    async setModelKeyStatus(orgId: string, id: string, status: ModelKey["status"]): Promise<void> {
      await db.execute(`UPDATE llm_provider_keys SET status = $3, last_verified_at = $4, updated_at = $4 WHERE org_id = $1 AND id = $2`, [orgId, id, status, now()]);
    },
    async deleteModelKey(orgId: string, id: string): Promise<ModelKey | null> {
      const key = await this.getModelKey(orgId, id);
      if (!key) return null;
      await executeBatch(db, [
        { text: `DELETE FROM llm_provider_keys WHERE org_id = $1 AND id = $2`, params: [orgId, id] },
        { text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id = $2`, params: [orgId, key.secretId] },
      ]);
      return key;
    },

    // ── bots ───────────────────────────────────────────────
    async listProfiles(orgId: string): Promise<BotProfile[]> {
      const { rows } = await db.execute(`SELECT * FROM bots_profiles WHERE org_id = $1 ORDER BY created_at DESC`, [orgId]);
      return rows.map(mapProfile);
    },
    async getProfile(orgId: string, projectId: string): Promise<BotProfile | null> {
      const { rows } = await db.execute(`SELECT * FROM bots_profiles WHERE org_id = $1 AND project_id = $2`, [orgId, projectId]);
      return rows[0] ? mapProfile(rows[0]) : null;
    },
    async upsertProfile(input: { orgId: string; projectId: string; displayName: string; description?: string | null; avatarUrl?: string | null }): Promise<BotProfile> {
      const t = now();
      await db.execute(
        `INSERT INTO bots_profiles (project_id, org_id, display_name, description, avatar_url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (project_id) DO UPDATE SET display_name = excluded.display_name, description = excluded.description,
           avatar_url = excluded.avatar_url, updated_at = excluded.updated_at
         WHERE bots_profiles.org_id = excluded.org_id`,
        [input.projectId, input.orgId, input.displayName, input.description ?? null, input.avatarUrl ?? null, t],
      );
      return (await this.getProfile(input.orgId, input.projectId))!;
    },
    // ── avatars (AD-48) ────────────────────────────────────
    /**
     * The public avatar route's one read: is `projectId` an active agent, and
     * does it have an uploaded image. Null when there is no such agent.
     */
    async avatarForPublic(projectId: string): Promise<{ upload: { contentType: string; bytesB64: string; sha256: string } | null } | null> {
      const { rows } = await db.execute(
        `SELECT p.id, a.content_type, a.bytes_b64, a.sha256
           FROM projects_projects p LEFT JOIN agent_avatars a ON a.project_id = p.id AND a.org_id = p.org_id
          WHERE p.id = $1 AND p.status = 'active'`,
        [projectId],
      );
      const r = rows[0];
      if (!r) return null;
      return { upload: r.bytes_b64 ? { contentType: String(r.content_type), bytesB64: String(r.bytes_b64), sha256: String(r.sha256) } : null };
    },
    async putAvatar(input: { orgId: string; projectId: string; contentType: string; bytesB64: string; byteLength: number; sha256: string }): Promise<void> {
      await db.execute(
        `INSERT INTO agent_avatars (project_id, org_id, content_type, bytes_b64, byte_length, sha256, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id) DO UPDATE SET content_type = excluded.content_type, bytes_b64 = excluded.bytes_b64,
           byte_length = excluded.byte_length, sha256 = excluded.sha256, updated_at = excluded.updated_at
         WHERE agent_avatars.org_id = excluded.org_id`,
        [input.projectId, input.orgId, input.contentType, input.bytesB64, input.byteLength, input.sha256, now()],
      );
    },
    async deleteAvatar(orgId: string, projectId: string): Promise<void> {
      await db.execute(`DELETE FROM agent_avatars WHERE org_id = $1 AND project_id = $2`, [orgId, projectId]);
    },
    /** Point the profile at an avatar (or none), creating the profile under `displayName` if it has none. */
    async setProfileAvatar(input: { orgId: string; projectId: string; displayName: string; avatarUrl: string | null }): Promise<BotProfile> {
      const t = now();
      await db.execute(
        `INSERT INTO bots_profiles (project_id, org_id, display_name, avatar_url, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (project_id) DO UPDATE SET avatar_url = excluded.avatar_url, updated_at = excluded.updated_at
         WHERE bots_profiles.org_id = excluded.org_id`,
        [input.projectId, input.orgId, input.displayName, input.avatarUrl, t],
      );
      return (await this.getProfile(input.orgId, input.projectId))!;
    },
    /** Give the agent a profile named `displayName` if it has none; one statement, never overwrites. */
    async ensureProfile(input: { orgId: string; projectId: string; displayName: string }): Promise<void> {
      const t = now();
      await db.execute(
        `INSERT INTO bots_profiles (project_id, org_id, display_name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (project_id) DO NOTHING`,
        [input.projectId, input.orgId, input.displayName, t],
      );
    },
    async listVersions(orgId: string, projectId: string): Promise<BotConfigVersion[]> {
      const { rows } = await db.execute(`SELECT * FROM bots_config_versions WHERE org_id = $1 AND project_id = $2 ORDER BY version DESC`, [orgId, projectId]);
      return rows.map(mapVersion);
    },
    async getVersionByStatus(orgId: string, projectId: string, status: "draft" | "published"): Promise<BotConfigVersion | null> {
      const { rows } = await db.execute(`SELECT * FROM bots_config_versions WHERE org_id = $1 AND project_id = $2 AND status = $3`, [orgId, projectId, status]);
      return rows[0] ? mapVersion(rows[0]) : null;
    },
    async getVersion(orgId: string, id: string): Promise<BotConfigVersion | null> {
      const { rows } = await db.execute(`SELECT * FROM bots_config_versions WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? mapVersion(rows[0]) : null;
    },
    /** The draft, created from the published version (or defaults) when there is none. */
    async ensureDraft(orgId: string, projectId: string, createdBy: string | null): Promise<BotConfigVersion> {
      const existing = await this.getVersionByStatus(orgId, projectId, "draft");
      if (existing) return existing;
      const published = await this.getVersionByStatus(orgId, projectId, "published");
      const { rows } = await db.execute(`SELECT COALESCE(MAX(version), 0) AS v FROM bots_config_versions WHERE project_id = $1`, [projectId]);
      const next = Number(rows[0]?.v ?? 0) + 1;
      const id = uuid();
      await db.execute(
        `INSERT INTO bots_config_versions (id, org_id, project_id, version, status, system_prompt, model_ref, provider_key_id, params_json, policy_ref, created_by)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
        [
          id,
          orgId,
          projectId,
          next,
          published?.systemPrompt ?? "",
          published?.modelRef ?? "workers-ai:@cf/zai-org/glm-5.3",
          published?.providerKeyId ?? null,
          JSON.stringify(published?.params ?? { temperature: 0.3, maxSteps: 8 }),
          published?.policyRef ?? "builtin:v1",
          createdBy,
        ],
      );
      return (await this.getVersionByStatus(orgId, projectId, "draft"))!;
    },
    /**
     * Apply `input` to the draft in one statement that returns the result
     * (AD-34): fields left out keep their value, params merge key by key. Only
     * when there is no draft yet is one made first and the update applied again.
     */
    async updateDraft(orgId: string, projectId: string, input: DraftInput, actor: string | null): Promise<BotConfigVersion> {
      const apply = async () => {
        const { rows } = await db.execute(
          `UPDATE bots_config_versions SET
             system_prompt = COALESCE($3, system_prompt),
             model_ref = COALESCE($4, model_ref),
             provider_key_id = CASE WHEN $5 = 1 THEN $6 ELSE provider_key_id END,
             params_json = json_patch(params_json, $7),
             updated_at = $8,
             edited_via = $9
           WHERE org_id = $1 AND project_id = $2 AND status = 'draft'
           RETURNING *`,
          [
            orgId,
            projectId,
            input.systemPrompt ?? null,
            input.modelRef ?? null,
            input.providerKeyId === undefined ? 0 : 1,
            input.providerKeyId ?? null,
            JSON.stringify(input.params ?? {}),
            now(),
            input.editedVia ?? null,
          ],
        );
        return rows[0] ? mapVersion(rows[0]) : null;
      };
      const updated = await apply();
      if (updated) return updated;
      await this.ensureDraft(orgId, projectId, actor);
      return (await apply())!;
    },
    /** Record who last changed the draft (AD-38): "mcp:<client>", or null for the console. */
    async setDraftEditedVia(orgId: string, projectId: string, via: string | null): Promise<void> {
      await db.execute(`UPDATE bots_config_versions SET edited_via = $3 WHERE org_id = $1 AND project_id = $2 AND status = 'draft'`, [orgId, projectId, via]);
    },
    /**
     * Publish the draft: the published version becomes superseded, the draft
     * becomes published with a snapshot of the grants — one atomic batch.
     */
    async publishDraft(orgId: string, projectId: string, grants: GrantRow[]): Promise<BotConfigVersion | null> {
      const draft = await this.getVersionByStatus(orgId, projectId, "draft");
      if (!draft) return null;
      const t = now();
      await executeBatch(db, [
        {
          text: `UPDATE bots_config_versions SET status = 'superseded', updated_at = $3 WHERE org_id = $1 AND project_id = $2 AND status = 'published'`,
          params: [orgId, projectId, t],
        },
        {
          text: `UPDATE bots_config_versions SET status = 'published', tool_grants_json = $3, published_at = $4, updated_at = $4 WHERE org_id = $1 AND id = $2 AND status = 'draft'`,
          params: [orgId, draft.id, JSON.stringify(grants), t],
        },
      ]);
      return this.getVersion(orgId, draft.id);
    },

    /**
     * Roll back: make an earlier published version live again (AD-18). Its
     * content was frozen when it was first published, grants included; the
     * current published version is superseded and the draft is untouched.
     * New threads run it at once; a thread keeps the version it started on.
     */
    async republishVersion(orgId: string, projectId: string, version: number): Promise<BotConfigVersion | null> {
      const { rows } = await db.execute(`SELECT id, status, published_at FROM bots_config_versions WHERE org_id = $1 AND project_id = $2 AND version = $3`, [orgId, projectId, version]);
      const target = rows[0];
      if (!target || target.status === "draft" || !target.published_at) return null;
      if (target.status === "published") return this.getVersion(orgId, String(target.id));
      const t = now();
      await executeBatch(db, [
        {
          text: `UPDATE bots_config_versions SET status = 'superseded', updated_at = $3 WHERE org_id = $1 AND project_id = $2 AND status = 'published'`,
          params: [orgId, projectId, t],
        },
        {
          text: `UPDATE bots_config_versions SET status = 'published', updated_at = $3 WHERE org_id = $1 AND id = $2 AND status = 'superseded'`,
          params: [orgId, String(target.id), t],
        },
      ]);
      return this.getVersion(orgId, String(target.id));
    },

    // ── slack ──────────────────────────────────────────────
    async upsertInstallation(i: Omit<SlackInstallation, "createdAt" | "status"> & { installedBy?: string | null }): Promise<SlackInstallation> {
      await db.execute(
        `INSERT INTO slack_installations (api_app_id, team_id, org_id, enterprise_id, team_name, mode, project_id, bot_user_id, bot_token_secret_id, signing_secret_id, scopes, status, installed_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active',$12)
         ON CONFLICT (api_app_id, team_id) DO UPDATE SET org_id = excluded.org_id, enterprise_id = excluded.enterprise_id, team_name = excluded.team_name,
           mode = excluded.mode, project_id = excluded.project_id, bot_user_id = excluded.bot_user_id, bot_token_secret_id = excluded.bot_token_secret_id,
           signing_secret_id = excluded.signing_secret_id, scopes = excluded.scopes, status = 'active', updated_at = $13`,
        [i.apiAppId, i.teamId, i.orgId, i.enterpriseId, i.teamName, i.mode, i.projectId, i.botUserId, i.botTokenSecretId, i.signingSecretId, i.scopes, i.installedBy ?? null, now()],
      );
      return (await this.getInstallation(i.apiAppId, i.teamId))!;
    },
    async saveAgentApp(a: Omit<SlackAgentApp, "createdAt"> & { createdBy?: string | null }): Promise<void> {
      await db.execute(
        `INSERT INTO slack_agent_apps (api_app_id, org_id, project_id, client_id, client_secret_id, signing_secret_id, created_via, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [a.apiAppId, a.orgId, a.projectId, a.clientId, a.clientSecretId, a.signingSecretId, a.createdVia, a.createdBy ?? null],
      );
    },
    async getAgentApp(orgId: string, projectId: string): Promise<SlackAgentApp | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_agent_apps WHERE org_id = $1 AND project_id = $2`, [orgId, projectId]);
      return rows[0] ? mapAgentApp(rows[0]) : null;
    },
    /** By app id alone: the ingress, before an installation exists. */
    async getAgentAppById(apiAppId: string): Promise<SlackAgentApp | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_agent_apps WHERE api_app_id = $1`, [apiAppId]);
      return rows[0] ? mapAgentApp(rows[0]) : null;
    },
    /** Remove an agent's own app: its installs are revoked, its secrets deleted. */
    async deleteAgentApp(orgId: string, projectId: string): Promise<SlackAgentApp | null> {
      const app = await this.getAgentApp(orgId, projectId);
      if (!app) return null;
      const installs = (await this.listInstallations(orgId)).filter((i) => i.apiAppId === app.apiAppId);
      for (const i of installs) await this.revokeInstallation(i.apiAppId, i.teamId);
      await executeBatch(db, [
        { text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id IN ($2, $3)`, params: [orgId, app.clientSecretId, app.signingSecretId] },
        { text: `DELETE FROM slack_agent_apps WHERE org_id = $1 AND api_app_id = $2`, params: [orgId, app.apiAppId] },
      ]);
      return app;
    },
    /** The gateway's lookup: by app and team, before the org is known. */
    async getInstallation(apiAppId: string, teamId: string): Promise<SlackInstallation | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_installations WHERE api_app_id = $1 AND team_id = $2`, [apiAppId, teamId]);
      return rows[0] ? mapInstallation(rows[0]) : null;
    },
    async listInstallations(orgId: string): Promise<SlackInstallation[]> {
      const { rows } = await db.execute(`SELECT * FROM slack_installations WHERE org_id = $1 ORDER BY created_at DESC`, [orgId]);
      return rows.map(mapInstallation);
    },
    async revokeInstallation(apiAppId: string, teamId: string): Promise<SlackInstallation | null> {
      const inst = await this.getInstallation(apiAppId, teamId);
      if (!inst) return null;
      const statements: { text: string; params: unknown[] }[] = [
        {
          text: `UPDATE slack_installations SET status = 'revoked', bot_token_secret_id = NULL, updated_at = $3 WHERE api_app_id = $1 AND team_id = $2`,
          params: [apiAppId, teamId, now()],
        },
      ];
      if (inst.botTokenSecretId) {
        statements.push({ text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id = $2`, params: [inst.orgId, inst.botTokenSecretId] });
      }
      await executeBatch(db, statements);
      return inst;
    },
    async listBindings(orgId: string, projectId?: string): Promise<SlackBinding[]> {
      const { rows } = projectId
        ? await db.execute(`SELECT * FROM slack_bindings WHERE org_id = $1 AND project_id = $2 ORDER BY created_at`, [orgId, projectId])
        : await db.execute(`SELECT * FROM slack_bindings WHERE org_id = $1 ORDER BY created_at`, [orgId]);
      return rows.map(mapBinding);
    },
    async replaceBindings(
      orgId: string,
      projectId: string,
      bindings: (Omit<SlackBinding, "id" | "orgId" | "projectId" | "env" | "runs"> & { runs?: SlackBinding["runs"]; env?: SlackBinding["env"] })[],
    ): Promise<SlackBinding[]> {
      await executeBatch(db, [
        { text: `DELETE FROM slack_bindings WHERE org_id = $1 AND project_id = $2`, params: [orgId, projectId] },
        ...bindings.map((b) => ({
          text: `INSERT INTO slack_bindings (id, org_id, team_id, channel_id, project_id, env, runs, trigger, command_slug) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          params: (() => {
            const runs = b.runs ?? (b.env === "stage" ? "draft" : "published");
            return [uuid(), orgId, b.teamId, b.channelId ?? "", projectId, runs === "draft" ? "stage" : "prod", runs, b.trigger, b.commandSlug ?? null];
          })(),
        })),
      ]);
      return this.listBindings(orgId, projectId);
    },
    /** Which bot answers here: an exact channel binding first, then the team's DM binding. */
    async resolveBinding(orgId: string, teamId: string, channelId: string, trigger: BindingTrigger): Promise<SlackBinding | null> {
      const { rows } = await db.execute(
        `SELECT * FROM slack_bindings WHERE org_id = $1 AND team_id = $2 AND channel_id = $3 AND trigger IN ($4, 'all') ORDER BY CASE trigger WHEN $4 THEN 0 ELSE 1 END LIMIT 1`,
        [orgId, teamId, channelId, trigger],
      );
      return rows[0] ? mapBinding(rows[0]) : null;
    },
    async resolveCommand(orgId: string, teamId: string, slug: string): Promise<SlackBinding | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_bindings WHERE org_id = $1 AND team_id = $2 AND command_slug = $3 LIMIT 1`, [orgId, teamId, slug]);
      return rows[0] ? mapBinding(rows[0]) : null;
    },

    // ── connectors ─────────────────────────────────────────
    async listServers(orgId: string): Promise<ConnectorServer[]> {
      const { rows } = await db.execute(`SELECT * FROM connectors_servers WHERE org_id = $1 ORDER BY created_at DESC, id DESC`, [orgId]);
      return rows.map(mapServer);
    },
    async getServer(orgId: string, id: string): Promise<ConnectorServer | null> {
      const { rows } = await db.execute(`SELECT * FROM connectors_servers WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? mapServer(rows[0]) : null;
    },
    async insertServer(s: { orgId: string; name: string; url: string; transport: ConnectorServer["transport"]; authType: ConnectorServer["authType"]; secretId: string | null; createdBy?: string | null }): Promise<ConnectorServer> {
      const id = uuid();
      await db.execute(
        `INSERT INTO connectors_servers (id, org_id, name, url, transport, auth_type, secret_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, s.orgId, s.name, s.url, s.transport, s.authType, s.secretId, s.createdBy ?? null],
      );
      return (await this.getServer(s.orgId, id))!;
    },
    async updateServerTools(orgId: string, id: string, result: { tools: CachedTool[] } | { error: string }): Promise<void> {
      const t = now();
      if ("error" in result) {
        await db.execute(`UPDATE connectors_servers SET status = 'error', last_error = $3, updated_at = $4 WHERE org_id = $1 AND id = $2`, [orgId, id, result.error.slice(0, 500), t]);
      } else {
        await db.execute(
          `UPDATE connectors_servers SET status = 'active', last_error = NULL, tools_cache_json = $3, tools_synced_at = $4, updated_at = $4 WHERE org_id = $1 AND id = $2`,
          [orgId, id, JSON.stringify(result.tools), t],
        );
      }
    },
    async deleteServer(orgId: string, id: string): Promise<ConnectorServer | null> {
      const s = await this.getServer(orgId, id);
      if (!s) return null;
      const client = await this.getOAuthClient(orgId, id);
      const statements: { text: string; params: unknown[] }[] = [
        { text: `DELETE FROM connectors_grants WHERE org_id = $1 AND server_id = $2`, params: [orgId, id] },
        // Every per-user token and the registered client go with the server.
        { text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id IN (SELECT secret_id FROM connectors_user_tokens WHERE org_id = $1 AND server_id = $2)`, params: [orgId, id] },
        { text: `DELETE FROM connectors_user_tokens WHERE org_id = $1 AND server_id = $2`, params: [orgId, id] },
        { text: `DELETE FROM connectors_oauth_pending WHERE org_id = $1 AND server_id = $2`, params: [orgId, id] },
        { text: `DELETE FROM connectors_oauth_clients WHERE org_id = $1 AND server_id = $2`, params: [orgId, id] },
        { text: `DELETE FROM connectors_servers WHERE org_id = $1 AND id = $2`, params: [orgId, id] },
      ];
      if (client?.clientSecretId) statements.push({ text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id = $2`, params: [orgId, client.clientSecretId] });
      if (s.secretId) statements.push({ text: `DELETE FROM vault_secrets WHERE org_id = $1 AND id = $2`, params: [orgId, s.secretId] });
      await executeBatch(db, statements);
      return s;
    },
    /** Point a server at a new secret (an OAuth token set replaced on refresh). */
    async setServerSecret(orgId: string, id: string, secretId: string | null): Promise<void> {
      await db.execute(`UPDATE connectors_servers SET secret_id = $3, updated_at = $4 WHERE org_id = $1 AND id = $2`, [orgId, id, secretId, now()]);
    },
    async saveOAuthClient(c: OAuthClient): Promise<void> {
      await db.execute(
        `INSERT INTO connectors_oauth_clients (server_id, org_id, issuer, authorization_endpoint, token_endpoint, client_id, client_secret_id, scope, resource)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (server_id) DO UPDATE SET issuer = excluded.issuer, authorization_endpoint = excluded.authorization_endpoint, token_endpoint = excluded.token_endpoint,
           client_id = excluded.client_id, client_secret_id = excluded.client_secret_id, scope = excluded.scope, resource = excluded.resource`,
        [c.serverId, c.orgId, c.issuer, c.authorizationEndpoint, c.tokenEndpoint, c.clientId, c.clientSecretId, c.scope, c.resource],
      );
    },
    async getOAuthClient(orgId: string, serverId: string): Promise<OAuthClient | null> {
      const { rows } = await db.execute(`SELECT * FROM connectors_oauth_clients WHERE org_id = $1 AND server_id = $2`, [orgId, serverId]);
      const r = rows[0];
      return r
        ? {
            serverId: String(r.server_id),
            orgId: String(r.org_id),
            issuer: String(r.issuer),
            authorizationEndpoint: String(r.authorization_endpoint),
            tokenEndpoint: String(r.token_endpoint),
            clientId: String(r.client_id),
            clientSecretId: str(r.client_secret_id),
            scope: str(r.scope),
            resource: String(r.resource),
          }
        : null;
    },
    async insertOAuthPending(p: OAuthPending): Promise<void> {
      // Expired authorizations are swept whenever a new one starts.
      await db.execute(`DELETE FROM connectors_oauth_pending WHERE expires_at < $1`, [Date.now()]);
      await db.execute(
        `INSERT INTO connectors_oauth_pending (state, org_id, server_id, slack_user_id, code_verifier, return_to, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [p.state, p.orgId, p.serverId, p.slackUserId, p.codeVerifier, p.returnTo, p.createdBy, p.expiresAt],
      );
    },
    /** Read and delete in one step: a state is good for one callback. */
    async takeOAuthPending(state: string): Promise<OAuthPending | null> {
      const { rows } = await db.execute(`DELETE FROM connectors_oauth_pending WHERE state = $1 RETURNING *`, [state]);
      const r = rows[0];
      return r
        ? {
            state: String(r.state),
            orgId: String(r.org_id),
            serverId: String(r.server_id),
            slackUserId: str(r.slack_user_id),
            codeVerifier: String(r.code_verifier),
            returnTo: str(r.return_to),
            createdBy: str(r.created_by),
            expiresAt: Number(r.expires_at),
          }
        : null;
    },
    async getUserToken(orgId: string, serverId: string, slackUserId: string): Promise<string | null> {
      const { rows } = await db.execute(`SELECT secret_id FROM connectors_user_tokens WHERE org_id = $1 AND server_id = $2 AND slack_user_id = $3`, [orgId, serverId, slackUserId]);
      return rows[0] ? String(rows[0].secret_id) : null;
    },
    /** Store a person's token; answers the secret it replaced (to remove). */
    async setUserToken(orgId: string, serverId: string, slackUserId: string, secretId: string): Promise<string | null> {
      const old = await this.getUserToken(orgId, serverId, slackUserId);
      await db.execute(
        `INSERT INTO connectors_user_tokens (org_id, server_id, slack_user_id, secret_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (server_id, slack_user_id) DO UPDATE SET secret_id = excluded.secret_id, created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        [orgId, serverId, slackUserId, secretId],
      );
      return old && old !== secretId ? old : null;
    },
    async countUserTokens(orgId: string, serverId: string): Promise<number> {
      const { rows } = await db.execute(`SELECT COUNT(*) AS n FROM connectors_user_tokens WHERE org_id = $1 AND server_id = $2`, [orgId, serverId]);
      return Number(rows[0]?.n ?? 0);
    },
    async listGrants(orgId: string, projectId: string): Promise<GrantRow[]> {
      const { rows } = await db.execute(`SELECT * FROM connectors_grants WHERE org_id = $1 AND project_id = $2 ORDER BY server_id, tool_name`, [orgId, projectId]);
      return rows.map(mapGrant);
    },
    async replaceGrants(orgId: string, projectId: string, grants: GrantRow[], actor: string | null): Promise<GrantRow[]> {
      await executeBatch(db, [
        { text: `DELETE FROM connectors_grants WHERE org_id = $1 AND project_id = $2`, params: [orgId, projectId] },
        ...grants.map((g) => ({
          text: `INSERT INTO connectors_grants (id, org_id, project_id, server_id, tool_name, mode, arg_constraints_json, description_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          params: [uuid(), orgId, projectId, g.serverId, g.toolName, g.mode, g.argConstraints ? JSON.stringify(g.argConstraints) : null, g.descriptionHash ?? null, actor],
        })),
      ]);
      return this.listGrants(orgId, projectId);
    },

    // ── runs ───────────────────────────────────────────────
    async startRun(input: StartRunInput): Promise<string> {
      const id = uuid();
      await db.execute(
        `INSERT INTO agent_runs (id, org_id, project_id, config_version_id, env, source, team_id, channel_id, thread_ts, slack_user_id, model, status, job_fire_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'running',$12)`,
        [id, input.orgId, input.projectId, input.configVersionId, input.env, input.source, input.teamId ?? null, input.channelId ?? null, input.threadTs ?? null, input.slackUserId ?? null, input.model ?? null, input.jobFireId ?? null],
      );
      return id;
    },
    async finishRun(orgId: string, runId: string, input: FinishRunInput): Promise<void> {
      const t = now();
      await executeBatch(db, [
        {
          text: `UPDATE agent_runs SET status = $3, tokens_in = $4, tokens_out = $5, cost_micros = $6, latency_ms = $7, error = $8, finished_at = $9 WHERE org_id = $1 AND id = $2`,
          params: [orgId, runId, input.status, input.tokensIn, input.tokensOut, input.costMicros ?? 0, input.latencyMs, input.error ?? null, t],
        },
        ...input.steps.slice(0, 200).map((s, i) => ({
          text: `INSERT INTO agent_run_steps (run_id, seq, org_id, kind, tool, policy_decision, duration_ms, redacted_io_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          params: [runId, i + 1, orgId, s.kind, s.tool ?? null, s.policyDecision ?? null, s.durationMs ?? null, s.io === undefined ? null : JSON.stringify(s.io)],
        })),
      ]);
    },
    async listRuns(orgId: string, projectId: string, opts: { limit?: number; before?: string } = {}): Promise<AgentRun[]> {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
      const { rows } = opts.before
        ? await db.execute(
            `SELECT * FROM agent_runs WHERE org_id = $1 AND project_id = $2 AND started_at < $3 ORDER BY started_at DESC, id DESC LIMIT $4`,
            [orgId, projectId, opts.before, limit],
          )
        : await db.execute(`SELECT * FROM agent_runs WHERE org_id = $1 AND project_id = $2 ORDER BY started_at DESC, id DESC LIMIT $3`, [orgId, projectId, limit]);
      return rows.map(mapRun);
    },
    async listRunsOrg(orgId: string, opts: { limit?: number; before?: string; projectIds?: string[] } = {}): Promise<AgentRun[]> {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
      const params: unknown[] = [orgId];
      let where = "org_id = $1";
      if (opts.before) {
        params.push(opts.before);
        where += ` AND started_at < $${params.length}`;
      }
      if (opts.projectIds) {
        if (opts.projectIds.length === 0) return [];
        const marks = opts.projectIds.map((id) => {
          params.push(id);
          return `$${params.length}`;
        });
        where += ` AND project_id IN (${marks.join(",")})`;
      }
      params.push(limit);
      const { rows } = await db.execute(`SELECT * FROM agent_runs WHERE ${where} ORDER BY started_at DESC, id DESC LIMIT $${params.length}`, params);
      return rows.map(mapRun);
    },
    async getRun(orgId: string, runId: string): Promise<(AgentRun & { steps: AgentRunStep[] }) | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_runs WHERE org_id = $1 AND id = $2`, [orgId, runId]);
      if (!rows[0]) return null;
      const steps = await db.execute(`SELECT * FROM agent_run_steps WHERE org_id = $1 AND run_id = $2 ORDER BY seq`, [orgId, runId]);
      return {
        ...mapRun(rows[0]),
        steps: steps.rows.map((s) => ({
          seq: Number(s.seq),
          kind: s.kind as AgentRunStep["kind"],
          tool: str(s.tool),
          policyDecision: (s.policy_decision as AgentRunStep["policyDecision"]) ?? null,
          durationMs: s.duration_ms === null ? null : Number(s.duration_ms),
          io: json<unknown>(s.redacted_io_json, null),
        })),
      };
    },
    async countRunsSince(orgId: string, since: string): Promise<number> {
      const { rows } = await db.execute(`SELECT COUNT(*) AS n FROM agent_runs WHERE org_id = $1 AND started_at >= $2`, [orgId, since]);
      return Number(rows[0]?.n ?? 0);
    },
  };
}

export type AgentsRepository = ReturnType<typeof createAgentsRepository>;
