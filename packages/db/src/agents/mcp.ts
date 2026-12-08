import type { SqlExecutor, SqlRow } from "../d1/executor.js";
import { executeBatch } from "../d1/executor.js";

// Agents over MCP (migration 250_agent_mcp, AD-20): connected clients, the
// agents each may act as, per-agent capabilities, the inbox index, and
// ask-first approvals. Every read and write is scoped by org_id.

const now = () => new Date().toISOString();
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

export type McpCapability = "slack.read" | "slack.post" | "agent.ask" | "tools.use" | "store.read" | "store.write" | "jobs.read" | "jobs.write" | "jobs.run";
export type McpMode = "off" | "allow" | "approve";
export const MCP_CAPABILITIES: McpCapability[] = ["slack.read", "slack.post", "agent.ask", "tools.use", "store.read", "store.write", "jobs.read", "jobs.write", "jobs.run"];
/** Design §7: reading and asking are on; posting as the agent asks first. Jobs (JB-7): reading is on; changing and running ask first. */
export const MCP_DEFAULTS: Record<McpCapability, McpMode> = {
  "slack.read": "allow",
  "slack.post": "approve",
  "agent.ask": "allow",
  "tools.use": "allow",
  "store.read": "allow",
  "store.write": "approve",
  "jobs.read": "allow",
  "jobs.write": "approve",
  "jobs.run": "approve",
};

export interface McpClient {
  id: string;
  orgId: string;
  name: string;
  kind: "key" | "oauth";
  grantedBy: string;
  allAgents: boolean;
  /** May also create agents and edit drafts for its person (AD-38). */
  builder: boolean;
  /** SR-4: may create agents without asking (only with builder). */
  createFreely: boolean;
  keyPrefix: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  agents: string[];
}

export interface InboxRow {
  orgId: string;
  projectId: string;
  teamId: string;
  channelId: string;
  ts: string;
  threadTs: string;
  author: string;
  kind: "mention" | "dm" | "message" | "reply";
  createdAt: string;
}

export interface McpApproval {
  id: string;
  orgId: string;
  /** Null for an org-level request: creating an agent (SR-4). */
  projectId: string | null;
  clientId: string;
  tool: string;
  input: Record<string, unknown>;
  status: "pending" | "approved" | "denied" | "expired";
  result: unknown;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  /** SR-3: the card in the management channel, and how it was decided. */
  cardChannelId: string | null;
  cardTs: string | null;
  decidedVia: string | null;
}

const mapClient = (r: SqlRow, agents: string[]): McpClient => ({
  id: String(r.id),
  orgId: String(r.org_id),
  name: String(r.name),
  kind: r.kind as McpClient["kind"],
  grantedBy: String(r.granted_by),
  allAgents: Number(r.all_agents) === 1,
  builder: Number(r.builder ?? 0) === 1,
  createFreely: Number(r.create_freely ?? 0) === 1,
  keyPrefix: str(r.key_prefix),
  lastUsedAt: str(r.last_used_at),
  revokedAt: str(r.revoked_at),
  createdAt: String(r.created_at),
  agents,
});

const mapApproval = (r: SqlRow): McpApproval => ({
  id: String(r.id),
  orgId: String(r.org_id),
  projectId: str(r.project_id),
  clientId: String(r.client_id),
  tool: String(r.tool),
  input: JSON.parse(String(r.input_json)) as Record<string, unknown>,
  status: r.status as McpApproval["status"],
  result: r.result_json ? JSON.parse(String(r.result_json)) : null,
  requestedAt: String(r.requested_at),
  decidedBy: str(r.decided_by),
  decidedAt: str(r.decided_at),
  cardChannelId: str(r.card_channel_id),
  cardTs: str(r.card_ts),
  decidedVia: str(r.decided_via),
});

export function createAgentMcpRepository(db: SqlExecutor) {
  const agentsOf = async (clientId: string): Promise<string[]> => {
    const { rows } = await db.execute(`SELECT project_id FROM agent_mcp_client_agents WHERE client_id = $1 ORDER BY project_id`, [clientId]);
    return rows.map((r) => String(r.project_id));
  };
  return {
    async createClient(c: { orgId: string; name: string; kind: "key" | "oauth"; grantedBy: string; allAgents: boolean; builder?: boolean; createFreely?: boolean; secretHash: string | null; keyPrefix: string | null; agents: string[] }): Promise<McpClient> {
      const id = crypto.randomUUID();
      await executeBatch(db, [
        {
          text: `INSERT INTO agent_mcp_clients (id, org_id, name, kind, granted_by, all_agents, secret_hash, key_prefix, builder, create_freely) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          params: [id, c.orgId, c.name, c.kind, c.grantedBy, c.allAgents ? 1 : 0, c.secretHash, c.keyPrefix, c.builder ? 1 : 0, c.builder && c.createFreely ? 1 : 0],
        },
        ...c.agents.map((p) => ({ text: `INSERT INTO agent_mcp_client_agents (client_id, org_id, project_id) VALUES ($1,$2,$3)`, params: [id, c.orgId, p] })),
      ]);
      return (await this.getClient(c.orgId, id))!;
    },
    async getClient(orgId: string, id: string): Promise<McpClient | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_clients WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? mapClient(rows[0], await agentsOf(id)) : null;
    },
    /** The MCP door's lookup: an active key by its hash. */
    async clientBySecretHash(hash: string): Promise<McpClient | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_clients WHERE secret_hash = $1 AND revoked_at IS NULL`, [hash]);
      return rows[0] ? mapClient(rows[0], await agentsOf(String(rows[0].id))) : null;
    },
    async listClients(orgId: string): Promise<McpClient[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_clients WHERE org_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, [orgId]);
      return Promise.all(rows.map(async (r) => mapClient(r, await agentsOf(String(r.id)))));
    },
    /** Clients that may act as this agent: granted it, or granted every agent. */
    async clientsForAgent(orgId: string, projectId: string): Promise<McpClient[]> {
      const { rows } = await db.execute(
        `SELECT c.* FROM agent_mcp_clients c WHERE c.org_id = $1 AND c.revoked_at IS NULL
           AND (c.all_agents = 1 OR EXISTS (SELECT 1 FROM agent_mcp_client_agents a WHERE a.client_id = c.id AND a.project_id = $2))
         ORDER BY c.created_at DESC`,
        [orgId, projectId],
      );
      return Promise.all(rows.map(async (r) => mapClient(r, await agentsOf(String(r.id)))));
    },
    async touchClient(id: string): Promise<void> {
      await db.execute(`UPDATE agent_mcp_clients SET last_used_at = $2 WHERE id = $1`, [id, now()]);
    },
    async revokeClient(orgId: string, id: string): Promise<boolean> {
      const { rows } = await db.execute(`UPDATE agent_mcp_clients SET revoked_at = $3 WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING id`, [orgId, id, now()]);
      return rows.length > 0;
    },
    /** Take one agent off a client; a client left with none (and not all-agents) is revoked. */
    async removeAgentFromClient(orgId: string, clientId: string, projectId: string): Promise<"removed" | "revoked" | null> {
      const c = await this.getClient(orgId, clientId);
      if (!c || c.revokedAt || (!c.allAgents && !c.agents.includes(projectId))) return null;
      if (c.allAgents || c.agents.length <= 1) {
        await this.revokeClient(orgId, clientId);
        return "revoked";
      }
      await db.execute(`DELETE FROM agent_mcp_client_agents WHERE org_id = $1 AND client_id = $2 AND project_id = $3`, [orgId, clientId, projectId]);
      return "removed";
    },

    /** SR-6: let a connection act as one more agent (a relay agent made for it). */
    async addAgentToClient(orgId: string, clientId: string, projectId: string): Promise<void> {
      await db.execute(`INSERT INTO agent_mcp_client_agents (client_id, org_id, project_id) SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM agent_mcp_client_agents WHERE client_id = $1 AND project_id = $3)`, [clientId, orgId, projectId]);
    },

    async capabilities(orgId: string, projectId: string): Promise<Record<McpCapability, McpMode>> {
      const { rows } = await db.execute(`SELECT capability, mode FROM agent_mcp_capabilities WHERE org_id = $1 AND project_id = $2`, [orgId, projectId]);
      const out = { ...MCP_DEFAULTS };
      for (const r of rows) out[r.capability as McpCapability] = r.mode as McpMode;
      return out;
    },
    async setCapabilities(orgId: string, projectId: string, modes: Partial<Record<McpCapability, McpMode>>): Promise<void> {
      const t = now();
      await executeBatch(
        db,
        Object.entries(modes).map(([cap, mode]) => ({
          text: `INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode, updated_at) VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT (project_id, capability) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
          params: [orgId, projectId, cap, mode, t],
        })),
      );
    },

    async recordInbox(r: Omit<InboxRow, "createdAt">): Promise<void> {
      await db.execute(
        `INSERT INTO agent_inbox (org_id, project_id, team_id, channel_id, ts, thread_ts, author, kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [r.orgId, r.projectId, r.teamId, r.channelId, r.ts, r.threadTs, r.author, r.kind],
      );
    },
    async listInbox(orgId: string, projectId: string, opts: { since?: string | null; kind?: string | null; limit?: number } = {}): Promise<InboxRow[]> {
      const { rows } = await db.execute(
        `SELECT * FROM agent_inbox WHERE org_id = $1 AND project_id = $2 AND created_at >= $3 AND ($4 = '' OR kind = $4) ORDER BY created_at DESC LIMIT $5`,
        [orgId, projectId, opts.since ?? "", opts.kind ?? "", Math.min(opts.limit ?? 50, 200)],
      );
      return rows.map((r) => ({
        orgId: String(r.org_id),
        projectId: String(r.project_id),
        teamId: String(r.team_id),
        channelId: String(r.channel_id),
        ts: String(r.ts),
        threadTs: String(r.thread_ts),
        author: String(r.author),
        kind: r.kind as InboxRow["kind"],
        createdAt: String(r.created_at),
      }));
    },
    /** Is this thread one the agent is part of? Answers its workspace if so. */
    async threadTeam(orgId: string, projectId: string, channelId: string, threadTs: string): Promise<string | null> {
      const { rows } = await db.execute(
        `SELECT team_id FROM agent_inbox WHERE org_id = $1 AND project_id = $2 AND channel_id = $3 AND (thread_ts = $4 OR ts = $4) LIMIT 1`,
        [orgId, projectId, channelId, threadTs],
      );
      return rows[0] ? String(rows[0].team_id) : null;
    },
    /** Channels the agent is in: its bindings and wherever it was reached. */
    async agentChannels(orgId: string, projectId: string): Promise<{ teamId: string; channelId: string; via: string }[]> {
      const { rows } = await db.execute(
        `SELECT team_id, channel_id, 'binding' AS via FROM slack_bindings WHERE org_id = $1 AND project_id = $2 AND channel_id <> ''
         UNION SELECT DISTINCT team_id, channel_id, 'inbox' AS via FROM agent_inbox WHERE org_id = $1 AND project_id = $2`,
        [orgId, projectId],
      );
      const seen = new Map<string, { teamId: string; channelId: string; via: string }>();
      for (const r of rows) {
        const key = `${r.team_id}:${r.channel_id}`;
        if (!seen.has(key) || r.via === "binding") seen.set(key, { teamId: String(r.team_id), channelId: String(r.channel_id), via: String(r.via) });
      }
      return [...seen.values()];
    },
    async pruneInbox(orgId: string, before: string): Promise<void> {
      await db.execute(`DELETE FROM agent_inbox WHERE org_id = $1 AND created_at < $2`, [orgId, before]);
    },

    async createApproval(a: { orgId: string; projectId: string | null; clientId: string; tool: string; input: Record<string, unknown> }): Promise<McpApproval> {
      const id = crypto.randomUUID();
      await db.execute(`INSERT INTO agent_mcp_approvals (id, org_id, project_id, client_id, tool, input_json) VALUES ($1,$2,$3,$4,$5,$6)`, [id, a.orgId, a.projectId, a.clientId, a.tool, JSON.stringify(a.input)]);
      return (await this.getApproval(a.orgId, id))!;
    },
    async getApproval(orgId: string, id: string): Promise<McpApproval | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_approvals WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? mapApproval(rows[0]) : null;
    },
    /** SR-4: the org's requests that belong to no agent yet (creating one). */
    async listOrgApprovals(orgId: string, status = "pending"): Promise<McpApproval[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_approvals WHERE org_id = $1 AND project_id IS NULL AND status = $2 ORDER BY requested_at DESC LIMIT 100`, [orgId, status]);
      return rows.map(mapApproval);
    },
    async listApprovals(orgId: string, projectId: string, status = "pending"): Promise<McpApproval[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_mcp_approvals WHERE org_id = $1 AND project_id = $2 AND status = $3 ORDER BY requested_at DESC LIMIT 100`, [orgId, projectId, status]);
      return rows.map(mapApproval);
    },
    /** Decide a pending approval once; false if it was already decided. */
    async decideApproval(orgId: string, id: string, d: { status: "approved" | "denied" | "expired"; by: string | null; result?: unknown; via?: "console" | "slack" }): Promise<boolean> {
      const { rows } = await db.execute(
        `UPDATE agent_mcp_approvals SET status = $3, decided_by = $4, decided_at = $5, result_json = $6, decided_via = $7 WHERE org_id = $1 AND id = $2 AND status = 'pending' RETURNING id`,
        [orgId, id, d.status, d.by, now(), d.result === undefined ? null : JSON.stringify(d.result), d.via ?? null],
      );
      return rows.length > 0;
    },
    /** SR-3: where the approval's card was posted. */
    async setApprovalCard(orgId: string, id: string, channelId: string, ts: string): Promise<void> {
      await db.execute(`UPDATE agent_mcp_approvals SET card_channel_id = $3, card_ts = $4 WHERE org_id = $1 AND id = $2`, [orgId, id, channelId, ts]);
    },
    /** How many times this client called one of `tools` since `since` (its runs' steps). */
    async recentCalls(clientId: string, tools: string[], since: string): Promise<number> {
      const marks = tools.map((_, i) => "$" + String(i + 3)).join(", ");
      const { rows } = await db.execute(
        `SELECT COUNT(*) AS n FROM agent_runs r JOIN agent_run_steps s ON s.run_id = r.id WHERE r.mcp_client_id = $1 AND r.started_at >= $2 AND s.tool IN (${marks})`,
        [clientId, since, ...tools],
      );
      return Number(rows[0]?.n ?? 0);
    },
    /**
     * Count a builder call and say whether it fits the per-minute limit
     * (AD-45). A refused call is not counted; rows older than a day go.
     */
    async takeBuilderCall(clientId: string, tool: string, perMinute: number): Promise<boolean> {
      const t = new Date();
      const since = new Date(t.getTime() - 60_000).toISOString();
      const { rows } = await db.execute(`SELECT COUNT(*) AS n FROM agent_mcp_builder_calls WHERE client_id = $1 AND at >= $2`, [clientId, since]);
      if (Number(rows[0]?.n ?? 0) >= perMinute) return false;
      await executeBatch(db, [
        { text: `INSERT INTO agent_mcp_builder_calls (client_id, tool, at) VALUES ($1, $2, $3)`, params: [clientId, tool, t.toISOString()] },
        { text: `DELETE FROM agent_mcp_builder_calls WHERE client_id = $1 AND at < $2`, params: [clientId, new Date(t.getTime() - 86_400_000).toISOString()] },
      ]);
      return true;
    },
    async setRunClient(orgId: string, runId: string, clientId: string): Promise<void> {
      await db.execute(`UPDATE agent_runs SET mcp_client_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, runId, clientId]);
    },
  };
}

export type AgentMcpRepository = ReturnType<typeof createAgentMcpRepository>;
