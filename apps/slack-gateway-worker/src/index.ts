import { fail, ok, requestIdOf } from "@saas/worker-kit";
import { handleAdmin, handleOAuthCallback, isAdminRoute } from "./admin.js";
import type { Env } from "./env.js";
import { handleCommand, handleEvents, handleInteractivity } from "./ingress.js";
import { AGENT_INGRESS, handleAgentApp, handleAgentAppCallback, isAgentAppRoute } from "./agent-app.js";
import { manifest } from "./manifest.js";
import { handleManagement, isManagementRoute } from "./management.js";
import { runRelayCare } from "./relay-care.js";

// slack-gateway-worker — public ingress for Slack (its own workers.dev host,
// not behind api-edge) plus the authenticated installation and binding
// routes that api-edge's agents facade forwards here.

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    const requestId = requestIdOf(request);
    try {
      if (pathname === "/health" && request.method === "GET") {
        return ok(
          {
            status: "ok",
            service: "slack-gateway-worker",
            environment: env.ENVIRONMENT ?? "unknown",
            slack: env.SLACK_SIGNING_SECRET ? "configured" : "not configured",
            oauth: Boolean(env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.OAUTH_STATE_SECRET),
            vault: Boolean(env.VAULT_KEK_V1),
            runtime: Boolean(env.AGENT_RUNTIME),
          },
          requestId,
        );
      }
      if (request.method === "POST" && pathname === "/slack/events") return await handleEvents(request, env, ctx);
      if (request.method === "POST" && pathname === "/slack/commands") return await handleCommand(request, env, ctx);
      if (request.method === "POST" && pathname === "/slack/interactivity") return await handleInteractivity(request, env, ctx);
      if (request.method === "GET" && pathname === "/slack/oauth/callback") return await handleOAuthCallback(request, env);
      if (request.method === "GET" && pathname === "/slack/manifest.json") return Response.json(manifest(env, new URL(request.url).host));
      // An agent's own app (AD-17): its request URLs name the agent; events are
      // verified with that app's signing secret, routed by api_app_id.
      const agentPath = AGENT_INGRESS.exec(pathname);
      if (agentPath) {
        const kind = agentPath[2];
        if (request.method === "GET" && kind === "oauth/callback") return await handleAgentAppCallback(request, env, agentPath[1]!);
        if (request.method === "POST" && kind === "events") return await handleEvents(request, env, ctx);
        if (request.method === "POST" && kind === "commands") return await handleCommand(request, env, ctx);
        if (request.method === "POST" && kind === "interactivity") return await handleInteractivity(request, env, ctx);
      }
      if (isAgentAppRoute(pathname)) return await handleAgentApp(request, env, requestId);
      if (isManagementRoute(pathname)) return await handleManagement(request, env, requestId);
      if (isAdminRoute(pathname)) return await handleAdmin(request, env, requestId);
      return fail("not_found", `Route not found: ${pathname}`, 404, requestId);
    } catch (err) {
      console.error("slack-gateway-worker: unhandled", err instanceof Error ? err.message : "error");
      return fail("internal_error", "Internal error", 500, requestId);
    }
  },
  /** SR-7: every five minutes — reminders for questions left open, and relay questions that expired. */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runRelayCare(env).then(() => undefined).catch((e) => console.error("slack-gateway: relay care failed", (e as Error).message)));
  },
} satisfies ExportedHandler<Env>;
