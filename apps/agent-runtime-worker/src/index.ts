import type { ModelMessage } from "ai";
import { parseModelRef } from "@saas/agent-core";
import { fail, invalid, ok, readJson, requestIdOf, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { loadBot, repoFor, runTurn } from "./engine.js";
import { threadName, type SlackTurn } from "./thread-agent.js";
import { handleMcpDoor } from "./mcp-door.js";
import { agentStoreName } from "./datastore.js";
import { JobRunRefusal, parseJobRun, startJobRun } from "./job-run.js";

export { ThreadAgent } from "./thread-agent.js";
export { AgentStore } from "./agent-store.js";

// agent-runtime-worker — internal only (workers_dev off): reached by
// slack-gateway-worker (POST /internal/turn → the thread's ThreadAgent) and
// bots-worker (POST /internal/playground, the draft config, no Slack), and
// the agent's datastore (POST /internal/store → its AgentStore, DS-2), and
// jobs-worker (POST /internal/job-run: a job's agent run, agent-jobs JB-11).

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function isTenantId(v: unknown): v is string {
  return typeof v === "string" && TENANT_ID_RE.test(v);
}

export { agentStoreName };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdOf(request);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/health") {
        const model = parseModelRef(null);
        return ok(
          {
            status: "ok",
            service: "agent-runtime-worker",
            environment: env.ENVIRONMENT ?? "unknown",
            model: { provider: model.provider, id: model.id },
            gateway: env.AI_GATEWAY_ID ?? null,
            vault: Boolean(env.VAULT_KEK_V1),
            threads: Boolean(env.THREAD_AGENT),
            store: Boolean(env.AGENT_STORE),
            connectors: Boolean(env.CONNECTORS_WORKER),
          },
          requestId,
        );
      }

      if (request.method === "POST" && pathname === "/internal/turn") {
        if (!env.THREAD_AGENT) return fail("internal_error", "ThreadAgent not bound", 503, requestId);
        const turn = await readJson<SlackTurn>(request);
        if (!turn?.orgId || !turn.projectId || !turn.teamId || !turn.channelId || !turn.threadTs || !turn.eventTs || !turn.botTokenSecretId) {
          return invalid(requestId, { turn: ["orgId, projectId, teamId, channelId, threadTs, eventTs and botTokenSecretId are required"] });
        }
        const stub = env.THREAD_AGENT.get(env.THREAD_AGENT.idFromName(threadName(turn)));
        const res = await stub.fetch("https://thread-agent/turn", { method: "POST", body: JSON.stringify(turn) });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      }

      // A person pressed Approve / Deny on an "ask first" call (AD-8). The
      // gateway has verified Slack's signature and that the thread belongs
      // to the installation's org; the thread checks it is the requester.
      if (request.method === "POST" && pathname === "/internal/approval") {
        if (!env.THREAD_AGENT) return fail("internal_error", "ThreadAgent not bound", 503, requestId);
        const body = await readJson<{ thread?: string; approvalId?: string; approved?: boolean; slackUserId?: string }>(request);
        if (!body?.thread || !body.approvalId || typeof body.approved !== "boolean" || !body.slackUserId) {
          return invalid(requestId, { body: ["thread, approvalId, approved and slackUserId are required"] });
        }
        const stub = env.THREAD_AGENT.get(env.THREAD_AGENT.idFromName(body.thread));
        const res = await stub.fetch("https://thread-agent/approval", {
          method: "POST",
          body: JSON.stringify({ approvalId: body.approvalId, approved: body.approved, slackUserId: body.slackUserId }),
        });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      }

      // A job's agent run (agentdesk-agent-jobs JB-11): queued on its thread, 202 at once.
      if (request.method === "POST" && pathname === "/internal/job-run") {
        if (!env.THREAD_AGENT) return fail("internal_error", "ThreadAgent not bound", 503, requestId);
        const run = parseJobRun(await readJson<unknown>(request));
        if (!run) return invalid(requestId, { body: ["orgId, projectId, job, fire, prompt, thread, maxMinutes and approvalTimeoutMinutes are required"] });
        try {
          const accepted = await startJobRun(env, run);
          return Response.json({ data: accepted, requestId }, { status: 202 });
        } catch (e) {
          if (e instanceof JobRunRefusal) return fail(e.code, e.message, e.status, requestId);
          throw e;
        }
      }

      // The agent's datastore (agentdesk-agent-datastore DS-2): one call to its
      // AgentStore. The caller has run the access check and passes the limits;
      // orgId and projectId are the internal ids (the DO meters under them).
      if (request.method === "POST" && pathname === "/internal/store") {
        if (!env.AGENT_STORE) return fail("internal_error", "AgentStore not bound", 503, requestId);
        const body = await readJson<{ orgId?: unknown; projectId?: unknown; op?: unknown }>(request);
        if (!body || !isTenantId(body.orgId) || !isTenantId(body.projectId) || typeof body.op !== "string") {
          return invalid(requestId, { body: ["orgId, projectId and op are required"] });
        }
        const { orgId, projectId, ...call } = body;
        const stub = env.AGENT_STORE.get(env.AGENT_STORE.idFromName(agentStoreName(orgId, projectId)));
        const res = await stub.fetch("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...call, tenant: { orgId, projectId } }) });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      }

      // The agent behind its MCP door (AD-22): its tools, a turn, one tool call.
      const door = await handleMcpDoor(request, env, pathname, requestId);
      if (door) return door;

      if (request.method === "POST" && pathname === "/internal/playground") {
        const body = await readJson<{ orgId?: string; projectId?: string; messages?: ModelMessage[]; userName?: string }>(request);
        if (!body?.orgId || !body.projectId || !Array.isArray(body.messages)) {
          return invalid(requestId, { body: ["orgId, projectId and messages are required"] });
        }
        const { repo } = repoFor(env);
        const bot = await loadBot(repo, body.orgId, body.projectId, { kind: "draft" });
        if (!bot) return fail("no_draft", "This bot has no configuration yet — save a draft first", 409, requestId);
        const result = await runTurn(env, bot, {
          orgId: body.orgId,
          projectId: body.projectId,
          env: env.ENVIRONMENT === "prod" ? "prod" : "stage",
          source: "playground",
          messages: body.messages,
          userName: body.userName,
        });
        const run = await repo.getRun(body.orgId, result.runId);
        return ok(
          {
            reply: result.reply,
            run: run && {
              id: toPublicId("run", run.id),
              status: run.status,
              model: result.model,
              tokensIn: run.tokensIn,
              tokensOut: run.tokensOut,
              latencyMs: run.latencyMs,
              error: run.error,
              steps: run.steps,
            },
          },
          requestId,
        );
      }

      return fail("not_found", `Route not found: ${pathname}`, 404, requestId);
    } catch (err) {
      console.error("agent-runtime-worker: unhandled", err instanceof Error ? err.message : "error");
      return fail("internal_error", "Internal error", 500, requestId);
    }
  },
} satisfies ExportedHandler<Env>;
