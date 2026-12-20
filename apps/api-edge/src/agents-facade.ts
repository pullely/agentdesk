import type { Env } from "./env.js";
import { errorResponse } from "./http.js";
import { replayOrExecute } from "./idempotency.js";
import { resolveActor } from "./resolve-actor.js";

// agentdesk (agentdesk-agent-bots): the authenticated routes of the four
// agent bounded contexts and the vault's model keys, forwarded to the Worker
// that owns each one with the actor headers every baseline facade sets. One
// table, so a new route group is one row. Matched before the generic project
// and org facades.

type Target = "CONFIG_WORKER" | "BOTS_WORKER" | "CONNECTORS_WORKER" | "SLACK_GATEWAY_WORKER" | "AGENT_MCP_WORKER";

const ROUTES: [RegExp, Target][] = [
  [/^\/v1\/organizations\/[^/]+\/model-keys(\/[^/]+(\/verify)?)?$/, "CONFIG_WORKER"],
  // bots-worker (AD-3): a bot per project, its config, grants, playground, runs.
  [/^\/v1\/organizations\/[^/]+\/bots$/, "BOTS_WORKER"],
  // AD-14: agents (a bot backed by a hidden project) and their templates.
  [/^\/v1\/organizations\/[^/]+\/(agents(\/[^/]+)?|agent-templates)$/, "BOTS_WORKER"],
  [/^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/bot(\/(versions|draft|publish|rollback|playground|avatar))?$/, "BOTS_WORKER"],
  [/^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/(grants|runs)$/, "BOTS_WORKER"],
  [/^\/v1\/organizations\/[^/]+\/runs(\/[^/]+)?$/, "BOTS_WORKER"],
  // DS-3: an agent's datastore — stores, items, export; DS-7: changes and shares.
  [/^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/datastore(\/[^/]+(\/(items(\/[^/]+)?|export|changes|shares(\/[^/]+)?))?)?$/, "BOTS_WORKER"],
  // JB-4: an agent's jobs — list, create, preview; a job, its run/pause/resume/preview, secrets and fires; JB-10: a webhook trigger's :rotate.
  [/^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/jobs(:preview|\/[^/:]+(:(run|pause|resume|preview)|\/fires|\/secrets\/[^/]+|\/triggers\/[^/:]+:rotate)?)?$/, "BOTS_WORKER"],
  // slack-gateway-worker (AD-5): installations, the install URL, bindings.
  [/^\/v1\/organizations\/[^/]+\/slack\/(installations(\/[^/]+)?|install-url)$/, "SLACK_GATEWAY_WORKER"],
  [/^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/slack\/bindings$/, "SLACK_GATEWAY_WORKER"],
  // SR-2: Slack account links, the management channel, link tickets.
  [/^\/v1\/organizations\/[^/]+\/slack\/(admin|management-channel|links\/[^/]+\/[^/]+)$/, "SLACK_GATEWAY_WORKER"],
  [/^\/v1\/slack\/link-tickets\/slk_[a-f0-9]{48}$/, "SLACK_GATEWAY_WORKER"],
  // AD-17: an agent's own Slack app — manifest, create, register, install, remove.
  [/^\/v1\/organizations\/[^/]+\/agents\/[^/]+\/slack\/app(\/(register|install-url))?$/, "SLACK_GATEWAY_WORKER"],
  // connectors-worker (AD-6): the org's MCP servers.
  [/^\/v1\/organizations\/[^/]+\/connectors(\/[^/]+(\/(sync|authorize))?)?$/, "CONNECTORS_WORKER"],
  // agent-mcp-worker (AD-20): an agent's MCP tab, and the org's connected clients.
  [/^\/v1\/organizations\/[^/]+\/agents\/[^/]+\/mcp(\/(keys|clients\/[^/]+|approvals\/[^/]+))?$/, "AGENT_MCP_WORKER"],
  [/^\/v1\/organizations\/[^/]+\/mcp\/clients(\/[^/]+)?$/, "AGENT_MCP_WORKER"],
  // SR-4: requests that belong to no agent yet (creating one over MCP).
  [/^\/v1\/organizations\/[^/]+\/mcp\/approvals(\/[^/]+)?$/, "AGENT_MCP_WORKER"],
  // SR-8: the org's relays.
  [/^\/v1\/organizations\/[^/]+\/mcp\/relays$/, "AGENT_MCP_WORKER"],
  // CLI-2: a relay's answers, for `desky relay wait`.
  [/^\/v1\/organizations\/[^/]+\/mcp\/relays\/rly_[A-Za-z0-9]+\/events$/, "AGENT_MCP_WORKER"],
  // AD-21: the consent screen for an MCP client's OAuth sign-in.
  [/^\/v1\/organizations\/[^/]+\/mcp\/authorize\/[A-Za-z0-9_-]+$/, "AGENT_MCP_WORKER"],
];

// The one agentdesk route with no session (AD-9): an OAuth authorization
// server sends the person's browser back here. connectors-worker owns the
// one-use state that makes it safe; the edge only forwards the query.
const OAUTH_CALLBACK = "/v1/connectors/oauth/callback";

export function isConnectorsCallback(pathname: string): boolean {
  return pathname === OAUTH_CALLBACK;
}

export async function handleConnectorsCallback(request: Request, env: Env, requestId: string): Promise<Response> {
  if (request.method !== "GET") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  const worker = (env as unknown as Record<string, Fetcher | undefined>).CONNECTORS_WORKER;
  if (!worker) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const url = new URL(request.url);
  try {
    return await worker.fetch(new URL(OAUTH_CALLBACK + url.search, "https://agents.internal").toString(), {
      method: "GET",
      headers: { "x-request-id": requestId },
      // A completed authorization answers with a 302 back to the console.
      // Followed here, that request would go over the service binding to
      // connectors-worker, which has no session for it and answers 401: hand
      // the redirect to the browser instead (as auth-facade does).
      redirect: "manual",
    });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

// AD-48: an agent's avatar, with no session — Slack fetches icon_url
// anonymously, and the console shows it in an <img>. Read-only (GET/HEAD);
// bots-worker answers 404 for an id that is no active agent. Nothing else
// under /v1/avatars is public.
const PUBLIC_AVATAR = /^\/v1\/avatars\/prj_[a-f0-9]{32}\.png$/;

export function isPublicAvatar(pathname: string): boolean {
  return PUBLIC_AVATAR.test(pathname);
}

export async function handlePublicAvatar(request: Request, env: Env, requestId: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  const worker = (env as unknown as Record<string, Fetcher | undefined>).BOTS_WORKER;
  if (!worker) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const url = new URL(request.url);
  try {
    const downstream = await worker.fetch(new URL(url.pathname + url.search, "https://agents.internal").toString(), {
      method: request.method,
      headers: { "x-request-id": requestId },
    });
    return new Response(downstream.body, { status: downstream.status, headers: downstream.headers });
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

// if-match / if-none-match carry an item's expected version (DS-3).
const FORWARDED_HEADERS = ["content-type", "traceparent", "idempotency-key", "if-match", "if-none-match"];

export function agentsTarget(pathname: string): Target | null {
  for (const [re, target] of ROUTES) if (re.test(pathname)) return target;
  return null;
}

export function isAgentsRoute(pathname: string): boolean {
  return agentsTarget(pathname) !== null;
}

export async function handleAgentsRoute(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }
  const targetName = agentsTarget(pathname)!;
  return replayOrExecute(request, requestId, env, "agents", async () => {
    const worker = (env as unknown as Record<string, Fetcher | undefined>)[targetName];
    if (!env.IDENTITY_WORKER || !worker) {
      return errorResponse("internal_error", "Service unavailable", 503, requestId);
    }
    const session = await resolveActor(request, env, requestId);
    if ("error" in session) return session.error;

    const headers = new Headers();
    headers.set("x-request-id", requestId);
    headers.set("x-actor-subject-id", session.subjectId);
    headers.set("x-actor-subject-type", session.subjectType);
    headers.set("x-actor-email", session.email);
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const url = new URL(request.url);
    const init: RequestInit = { method: request.method, headers };
    if (request.method !== "GET" && request.method !== "DELETE") init.body = request.body;
    try {
      const downstream = await worker.fetch(new URL(pathname + url.search, "https://agents.internal").toString(), init);
      return new Response(downstream.body, { status: downstream.status, headers: downstream.headers });
    } catch {
      return errorResponse("internal_error", "Service unavailable", 503, requestId);
    }
  });
}
