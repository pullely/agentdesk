import { WorkerEntrypoint } from "cloudflare:workers";
import { createSqlExecutor } from "@saas/db/d1";
import { fail, ok, requestIdOf } from "@saas/worker-kit";
import { decideMcpApproval, type Decision } from "./approvals.js";
import { handleAdmin, isAdminRoute } from "./admin.js";
import type { Env } from "./env.js";
import { handleMcp, PROTOCOL_VERSION } from "./mcp.js";
import { handleConsent, handleOAuthPublic, isConsentRoute } from "./oauth.js";

// agent-mcp-worker — every agent is also an MCP server (design §7, AD5).
// Public: POST /mcp on its own workers.dev host, for MCP clients holding an
// agent API key or an OAuth access token, and the OAuth 2.1 endpoints (AD-21). Authenticated, through api-edge:
// the MCP tab — capabilities, keys, clients, approvals.

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdOf(request);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/health") {
        return ok({ status: "ok", service: "agent-mcp-worker", environment: env.ENVIRONMENT ?? "unknown", protocol: PROTOCOL_VERSION, vault: Boolean(env.VAULT_KEK_V1) }, requestId);
      }
      if (pathname === "/mcp") return await handleMcp(request, env);
      const oauth = await handleOAuthPublic(request, env, pathname);
      if (oauth) return oauth;
      if (isConsentRoute(pathname)) return await handleConsent(request, env, requestId);
      if (isAdminRoute(pathname)) return await handleAdmin(request, env, requestId);
      return fail("not_found", `Route not found: ${pathname}`, 404, requestId);
    } catch (err) {
      console.error("agent-mcp-worker: unhandled", err instanceof Error ? err.message : "error");
      return fail("internal_error", "Internal error", 500, requestId);
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * SR-3: deciding an approval from a Slack card. A named entrypoint is
 * reachable only over a service binding (slack-gateway-worker's), never from
 * this Worker's public host. The gateway has already checked the click came
 * from the org's own workspace and maps the Slack user to a linked person;
 * the rule on who may decide is applied here, as for the console.
 */
export class McpApprovals extends WorkerEntrypoint<Env> {
  async decide(input: { orgId: string; approvalId: string; approved: boolean; personSubject: string }): Promise<Decision> {
    if (!this.env.PLATFORM_DB) return { ok: false, code: "conflict", message: "agentdesk is not available right now." };
    return decideMcpApproval(this.env, createSqlExecutor(this.env.PLATFORM_DB), { ...input, via: "slack", requestId: crypto.randomUUID() });
  }
}
