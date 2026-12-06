import type {
  AgentRun,
  AgentSummary,
  AgentTemplate,
  CreateAgentRequest,
  Bot,
  BotConfigVersion,
  BotProfile,
  CreateMcpServerRequest,
  CreatedMcpServer,
  CreateModelKeyRequest,
  McpServer,
  ModelKey,
  PlaygroundRequest,
  PlaygroundResponse,
  SlackBinding,
  SlackInstallation,
  OrgMcpApproval,
  AgentRelay,
  SlackAdmin,
  SlackLinkTicket,
  SlackManagementChannel,
  SlackPersonLink,
  AgentMcp,
  AgentMcpClient,
  McpCapabilityMode,
  McpCapabilityName,
  AgentSlackApp,
  ToolGrant,
  UpdateDraftRequest,
} from "@saas/contracts/agents";

import type { RequestOptions, Transport } from "./transport.js";

const o = (orgId: string) => `/v1/organizations/${encodeURIComponent(orgId)}`;
const p = (orgId: string, projectId: string) => `${o(orgId)}/projects/${encodeURIComponent(projectId)}`;

/**
 * agentdesk's bot platform: bots (one per project), model keys, MCP
 * connectors, Slack installations and bindings, runs. Backed by bots-worker,
 * config-worker, connectors-worker and slack-gateway-worker through
 * api-edge's agents facade.
 */
export class AgentsClient {
  constructor(private readonly transport: Transport) {}

  // ── agents (AD-14) ────────────────────────────────────────
  listAgents(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentSummary[]>({ method: "GET", path: `${o(orgId)}/agents` }, opts);
  }
  listTemplates(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentTemplate[]>({ method: "GET", path: `${o(orgId)}/agent-templates` }, opts);
  }
  createAgent(orgId: string, body: CreateAgentRequest, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; name: string; template: string; status: "draft" }>({ method: "POST", path: `${o(orgId)}/agents`, body }, opts);
  }
  deleteAgent(orgId: string, agentId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; deleted: boolean }>({ method: "DELETE", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}` }, opts);
  }

  // ── bots ──────────────────────────────────────────────────
  listBots(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<BotProfile[]>({ method: "GET", path: `${o(orgId)}/bots` }, opts);
  }
  getBot(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<Bot>({ method: "GET", path: `${p(orgId, projectId)}/bot` }, opts);
  }
  updateProfile(orgId: string, projectId: string, body: { displayName?: string; description?: string; avatarUrl?: string }, opts: RequestOptions = {}) {
    return this.transport.request<BotProfile>({ method: "PUT", path: `${p(orgId, projectId)}/bot`, body }, opts);
  }
  /** Upload the agent's avatar: a PNG, JPEG, WebP or GIF of at most 256 KB (AD-48). */
  uploadAvatar(orgId: string, projectId: string, image: Blob | ArrayBuffer | Uint8Array, contentType: string, opts: RequestOptions = {}) {
    return this.transport.request<BotProfile>({ method: "PUT", path: `${p(orgId, projectId)}/bot/avatar`, rawBody: { contentType, data: image } }, opts);
  }
  /** Remove the uploaded or URL avatar: the agent shows its generated one again (AD-48). */
  resetAvatar(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<BotProfile>({ method: "DELETE", path: `${p(orgId, projectId)}/bot/avatar` }, opts);
  }
  listVersions(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<BotConfigVersion[]>({ method: "GET", path: `${p(orgId, projectId)}/bot/versions` }, opts);
  }
  updateDraft(orgId: string, projectId: string, body: UpdateDraftRequest, opts: RequestOptions = {}) {
    return this.transport.request<BotConfigVersion>({ method: "PUT", path: `${p(orgId, projectId)}/bot/draft`, body }, opts);
  }
  publish(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<BotConfigVersion>({ method: "POST", path: `${p(orgId, projectId)}/bot/publish` }, opts);
  }
  /** Make an earlier published version live again (AD-18). */
  rollback(orgId: string, projectId: string, version: number, opts: RequestOptions = {}) {
    return this.transport.request<BotConfigVersion>({ method: "POST", path: `${p(orgId, projectId)}/bot/rollback`, body: { version } }, opts);
  }
  playground(orgId: string, projectId: string, body: PlaygroundRequest, opts: RequestOptions = {}) {
    return this.transport.request<PlaygroundResponse>({ method: "POST", path: `${p(orgId, projectId)}/bot/playground`, body }, opts);
  }
  listGrants(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<ToolGrant[]>({ method: "GET", path: `${p(orgId, projectId)}/grants` }, opts);
  }
  replaceGrants(orgId: string, projectId: string, grants: ToolGrant[], opts: RequestOptions = {}) {
    return this.transport.request<ToolGrant[]>({ method: "PUT", path: `${p(orgId, projectId)}/grants`, body: { grants } }, opts);
  }
  listRuns(orgId: string, projectId: string, query: { limit?: number; before?: string } = {}, opts: RequestOptions = {}) {
    return this.transport.request<AgentRun[]>(
      { method: "GET", path: `${p(orgId, projectId)}/runs`, query: { ...(query.limit ? { limit: String(query.limit) } : {}), ...(query.before ? { before: query.before } : {}) } },
      opts,
    );
  }
  listOrgRuns(orgId: string, query: { limit?: number; before?: string } = {}, opts: RequestOptions = {}) {
    return this.transport.request<(AgentRun & { agentName: string })[]>(
      { method: "GET", path: `${o(orgId)}/runs`, query: { ...(query.limit ? { limit: String(query.limit) } : {}), ...(query.before ? { before: query.before } : {}) } },
      opts,
    );
  }
  getRun(orgId: string, runId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentRun>({ method: "GET", path: `${o(orgId)}/runs/${encodeURIComponent(runId)}` }, opts);
  }

  // ── model keys ────────────────────────────────────────────
  listModelKeys(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<ModelKey[]>({ method: "GET", path: `${o(orgId)}/model-keys` }, opts);
  }
  addModelKey(orgId: string, body: CreateModelKeyRequest, opts: RequestOptions = {}) {
    return this.transport.request<ModelKey>({ method: "POST", path: `${o(orgId)}/model-keys`, body }, opts);
  }
  verifyModelKey(orgId: string, keyId: string, opts: RequestOptions = {}) {
    return this.transport.request<ModelKey>({ method: "POST", path: `${o(orgId)}/model-keys/${encodeURIComponent(keyId)}/verify` }, opts);
  }
  removeModelKey(orgId: string, keyId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; deleted: boolean }>({ method: "DELETE", path: `${o(orgId)}/model-keys/${encodeURIComponent(keyId)}` }, opts);
  }

  // ── connectors ────────────────────────────────────────────
  listConnectors(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<McpServer[]>({ method: "GET", path: `${o(orgId)}/connectors` }, opts);
  }
  addConnector(orgId: string, body: CreateMcpServerRequest, opts: RequestOptions = {}) {
    return this.transport.request<CreatedMcpServer>({ method: "POST", path: `${o(orgId)}/connectors`, body }, opts);
  }
  /** OAuth connectors: a fresh authorization URL (re-authorize, or finish adding one). */
  authorizeConnector(orgId: string, serverId: string, returnTo?: string, opts: RequestOptions = {}) {
    return this.transport.request<{ authorizeUrl: string }>({ method: "POST", path: `${o(orgId)}/connectors/${encodeURIComponent(serverId)}/authorize`, body: returnTo ? { returnTo } : {} }, opts);
  }
  syncConnector(orgId: string, serverId: string, opts: RequestOptions = {}) {
    return this.transport.request<McpServer & { changedTools: string[] }>({ method: "POST", path: `${o(orgId)}/connectors/${encodeURIComponent(serverId)}/sync` }, opts);
  }
  removeConnector(orgId: string, serverId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; deleted: boolean }>({ method: "DELETE", path: `${o(orgId)}/connectors/${encodeURIComponent(serverId)}` }, opts);
  }

  // ── slack ─────────────────────────────────────────────────
  listSlackInstallations(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<SlackInstallation[]>({ method: "GET", path: `${o(orgId)}/slack/installations` }, opts);
  }
  slackInstallUrl(orgId: string, returnTo?: string, opts: RequestOptions = {}) {
    return this.transport.request<{ url: string }>({ method: "POST", path: `${o(orgId)}/slack/install-url`, body: returnTo ? { returnTo } : {} }, opts);
  }
  registerSlackApp(orgId: string, body: { apiAppId: string; teamId: string; teamName?: string; botToken: string; signingSecret?: string; botUserId?: string; projectId?: string }, opts: RequestOptions = {}) {
    return this.transport.request<SlackInstallation>({ method: "POST", path: `${o(orgId)}/slack/installations`, body }, opts);
  }
  removeSlackInstallation(orgId: string, teamId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ teamId: string; revoked: number }>({ method: "DELETE", path: `${o(orgId)}/slack/installations/${encodeURIComponent(teamId)}` }, opts);
  }
  // ── SR-2: Slack account links and the management channel ──
  slackAdmin(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<SlackAdmin>({ method: "GET", path: `${o(orgId)}/slack/admin` }, opts);
  }
  /** Point at a private channel the app is in, or (no channelId) make agentdesk-admins again. */
  setManagementChannel(orgId: string, body: { teamId?: string; channelId?: string }, opts: RequestOptions = {}) {
    return this.transport.request<SlackManagementChannel>({ method: "PUT", path: `${o(orgId)}/slack/management-channel`, body }, opts);
  }
  unlinkSlack(orgId: string, teamId: string, slackUserId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ teamId: string; slackUserId: string; unlinked: boolean }>({ method: "DELETE", path: `${o(orgId)}/slack/links/${encodeURIComponent(teamId)}/${encodeURIComponent(slackUserId)}` }, opts);
  }
  peekSlackLink(ticket: string, opts: RequestOptions = {}) {
    return this.transport.request<SlackLinkTicket>({ method: "GET", path: `/v1/slack/link-tickets/${encodeURIComponent(ticket)}` }, opts);
  }
  claimSlackLink(ticket: string, opts: RequestOptions = {}) {
    return this.transport.request<SlackPersonLink & { org: string; invitedToManagementChannel: boolean }>({ method: "POST", path: `/v1/slack/link-tickets/${encodeURIComponent(ticket)}` }, opts);
  }
  // ── an agent's own Slack app (AD-17) ─────────────────────
  getAgentSlackApp(orgId: string, agentId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentSlackApp>({ method: "GET", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/slack/app` }, opts);
  }
  /** Create the app with a Slack app configuration token (used once, never stored). */
  createAgentSlackApp(orgId: string, agentId: string, body: { configToken: string; returnTo?: string }, opts: RequestOptions = {}) {
    return this.transport.request<AgentSlackApp>({ method: "POST", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/slack/app`, body }, opts);
  }
  /** Register an app created from the prefilled link, with its credentials. */
  registerAgentSlackApp(orgId: string, agentId: string, body: { apiAppId: string; clientId: string; clientSecret: string; signingSecret: string; returnTo?: string }, opts: RequestOptions = {}) {
    return this.transport.request<AgentSlackApp>({ method: "POST", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/slack/app/register`, body }, opts);
  }
  agentSlackInstallUrl(orgId: string, agentId: string, returnTo?: string, opts: RequestOptions = {}) {
    return this.transport.request<{ installUrl: string }>({ method: "POST", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/slack/app/install-url`, body: returnTo ? { returnTo } : {} }, opts);
  }
  removeAgentSlackApp(orgId: string, agentId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ removed: boolean; apiAppId: string }>({ method: "DELETE", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/slack/app` }, opts);
  }
  // ── agents over MCP (AD-20) ───────────────────────────────
  getAgentMcp(orgId: string, agentId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentMcp>({ method: "GET", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/mcp` }, opts);
  }
  setAgentMcpCapabilities(orgId: string, agentId: string, capabilities: Partial<Record<McpCapabilityName, McpCapabilityMode>>, opts: RequestOptions = {}) {
    return this.transport.request<{ capabilities: Record<McpCapabilityName, McpCapabilityMode> }>({ method: "PUT", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/mcp`, body: { capabilities } }, opts);
  }
  /** A new agent API key — the key is in this response only. */
  createAgentMcpKey(orgId: string, agentId: string, name: string, opts: RequestOptions = {}) {
    return this.transport.request<{ client: AgentMcpClient; key: string; endpoint: string }>({ method: "POST", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/mcp/keys`, body: { name } }, opts);
  }
  removeAgentMcpClient(orgId: string, agentId: string, clientId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; outcome: string }>({ method: "DELETE", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/mcp/clients/${encodeURIComponent(clientId)}` }, opts);
  }
  decideAgentMcpApproval(orgId: string, agentId: string, approvalId: string, approved: boolean, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; status: string; result?: unknown }>({ method: "POST", path: `${o(orgId)}/agents/${encodeURIComponent(agentId)}/mcp/approvals/${encodeURIComponent(approvalId)}`, body: { approved } }, opts);
  }
  /** The consent screen for an MCP client's sign-in (AD-21). */
  getMcpConsent(orgId: string, requestId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ client: { name: string; redirectHost: string }; agents: { id: string; name: string; canAct: boolean }[]; builderAvailable?: boolean; expiresAt: string }>(
      { method: "GET", path: `${o(orgId)}/mcp/authorize/${encodeURIComponent(requestId)}` },
      opts,
    );
  }
  decideMcpConsent(orgId: string, requestId: string, body: { approve: boolean; agents?: string[]; allAgents?: boolean; builder?: boolean; createFreely?: boolean }, opts: RequestOptions = {}) {
    return this.transport.request<{ redirectTo: string }>({ method: "POST", path: `${o(orgId)}/mcp/authorize/${encodeURIComponent(requestId)}`, body }, opts);
  }
  /** SR-4: requests waiting for approval that belong to no agent yet (creating one). */
  listOrgMcpApprovals(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<OrgMcpApproval[]>({ method: "GET", path: `${o(orgId)}/mcp/approvals` }, opts);
  }
  decideOrgMcpApproval(orgId: string, approvalId: string, approved: boolean, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; status: "approved" | "denied"; result?: unknown }>({ method: "POST", path: `${o(orgId)}/mcp/approvals/${encodeURIComponent(approvalId)}`, body: { approved } }, opts);
  }
  /** SR-8: the org's relays, newest activity first. */
  listRelays(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentRelay[]>({ method: "GET", path: `${o(orgId)}/mcp/relays` }, opts);
  }
  listMcpClients(orgId: string, opts: RequestOptions = {}) {
    return this.transport.request<AgentMcpClient[]>({ method: "GET", path: `${o(orgId)}/mcp/clients` }, opts);
  }
  revokeMcpClient(orgId: string, clientId: string, opts: RequestOptions = {}) {
    return this.transport.request<{ id: string; revoked: boolean }>({ method: "DELETE", path: `${o(orgId)}/mcp/clients/${encodeURIComponent(clientId)}` }, opts);
  }
  listBindings(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<SlackBinding[]>({ method: "GET", path: `${p(orgId, projectId)}/slack/bindings` }, opts);
  }
  replaceBindings(orgId: string, projectId: string, bindings: SlackBinding[], opts: RequestOptions = {}) {
    return this.transport.request<SlackBinding[]>({ method: "PUT", path: `${p(orgId, projectId)}/slack/bindings`, body: { bindings } }, opts);
  }
}
