import { DurableObject } from "cloudflare:workers";
import { checkRemoteUrl, OWN_DOMAINS } from "@saas/agent-core/ssrf";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import type { Env } from "./env.js";
import { callTool, connect, McpError, type McpConnection } from "./mcp-client.js";
import { bearerFor, UserAuthRequired } from "./tokens.js";

// McpSession — one Durable Object per org:server (per org:server:user for a
// connector that acts as each Slack user). It holds the live MCP session (the
// server's mcp-session-id) and the bearer in memory only, so tool calls across
// turns and threads reuse one connection; an expired session or a 401
// reconnects once, refreshing an OAuth token if it is stale. Concurrent calls
// are capped.

const MAX_INFLIGHT = 8;

export class McpSession extends DurableObject<Env> {
  private conn: McpConnection | null = null;
  private inflight = 0;

  override async fetch(request: Request): Promise<Response> {
    const { orgId, serverId, tool, arguments: args, slackUserId } = (await request.json()) as {
      orgId: string;
      serverId: string;
      tool: string;
      arguments: unknown;
      slackUserId?: string | null;
    };
    if (this.inflight >= MAX_INFLIGHT) return Response.json({ error: { message: "Too many concurrent tool calls for this connector" } }, { status: 429 });
    this.inflight++;
    try {
      const result = await this.call(orgId, serverId, tool, args, slackUserId ?? null);
      return Response.json({ data: result });
    } catch (e) {
      if (e instanceof UserAuthRequired) {
        return Response.json({ error: { code: "user_auth_required", message: e.message, authorizeUrl: e.authorizeUrl } }, { status: 409 });
      }
      return Response.json({ error: { message: (e as Error).message } }, { status: 502 });
    } finally {
      this.inflight--;
    }
  }

  private async open(orgId: string, serverId: string, slackUserId: string | null): Promise<McpConnection> {
    if (!this.env.PLATFORM_DB) throw new Error("PLATFORM_DB is not bound");
    const repo = createAgentsRepository(createSqlExecutor(this.env.PLATFORM_DB));
    const server = await repo.getServer(orgId, serverId);
    if (!server || server.status === "disabled") throw new Error("connector not found");
    const check = checkRemoteUrl(server.url, { ownWorkersDevPrefix: "agentdesk-", ownDomains: OWN_DOMAINS });
    if (!check.ok) throw new Error(`connector URL refused: ${check.reason}`);
    return connect(server.url, await bearerFor(this.env, repo, server, slackUserId));
  }

  private async call(orgId: string, serverId: string, tool: string, args: unknown, slackUserId: string | null) {
    if (!this.conn) this.conn = await this.open(orgId, serverId, slackUserId);
    try {
      return await callTool(this.conn, tool, args);
    } catch (e) {
      if (e instanceof McpError && (e.sessionExpired || e.status === 401)) {
        this.conn = await this.open(orgId, serverId, slackUserId);
        return callTool(this.conn, tool, args);
      }
      throw e;
    }
  }
}
