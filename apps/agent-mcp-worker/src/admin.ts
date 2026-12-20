import { createAgentMcpRepository, createAgentsRepository, createRelaysRepository, MCP_CAPABILITIES, type McpCapability, type McpClient, type McpMode } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { actorOf, actorUuid, authorize, dispatch, fail, invalid, list, notFound, ok, parsePublicId, readJson, recordAudit, toPublicId, unauthenticated, unavailable } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { sha256Hex } from "./mcp.js";
import { decideMcpApproval } from "./approvals.js";
import { publicAgentId } from "./tools.js";
import { relayEventsFor } from "./wait.js";

// The MCP tab (through api-edge): what MCP clients may do with an agent, its
// API keys, the clients that can act as it, and the posts waiting for their
// person's approval; and the org's list of connected clients.

const A = "^/v1/organizations/([^/]+)/agents/([^/]+)/mcp";
const AGENT = new RegExp(`${A}$`);
const KEYS = new RegExp(`${A}/keys$`);
const AGENT_CLIENT = new RegExp(`${A}/clients/([^/]+)$`);
const APPROVAL = new RegExp(`${A}/approvals/([^/]+)$`);
const ORG_CLIENTS = /^\/v1\/organizations\/([^/]+)\/mcp\/clients$/;
const ORG_CLIENT = /^\/v1\/organizations\/([^/]+)\/mcp\/clients\/([^/]+)$/;
// SR-4: requests that belong to no agent yet (creating one).
const ORG_APPROVALS = /^\/v1\/organizations\/([^/]+)\/mcp\/approvals$/;
const ORG_APPROVAL = /^\/v1\/organizations\/([^/]+)\/mcp\/approvals\/([^/]+)$/;
// SR-8: the org's relays (Claude sessions' threads in Slack).
const ORG_RELAYS = /^\/v1\/organizations\/([^/]+)\/mcp\/relays$/;
// CLI-2: a relay's answers for the desky CLI (`desky relay wait`).
const RELAY_EVENTS = /^\/v1\/organizations\/([^/]+)\/mcp\/relays\/([^/]+)\/events$/;
const MODES: McpMode[] = ["off", "allow", "approve"];

export function isAdminRoute(pathname: string): boolean {
  return [AGENT, KEYS, AGENT_CLIENT, APPROVAL, ORG_CLIENTS, ORG_CLIENT, ORG_APPROVALS, ORG_APPROVAL, ORG_RELAYS, RELAY_EVENTS].some((re) => re.test(pathname));
}

export const publicClient = (c: McpClient) => ({
  id: toPublicId("mcc", c.id),
  name: c.name,
  kind: c.kind,
  grantedBy: toPublicId("usr", c.grantedBy),
  allAgents: c.allAgents,
  builder: c.builder,
  createFreely: c.createFreely,
  agents: c.agents.map(publicAgentId),
  keyPrefix: c.keyPrefix,
  lastUsedAt: c.lastUsedAt,
  createdAt: c.createdAt,
});

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function handleAdmin(request: Request, env: Env, requestId: string): Promise<Response> {
  const actor = actorOf(request);
  if (!actor) return unauthenticated(requestId);
  if (!env.PLATFORM_DB) return unavailable(requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const repo = createAgentsRepository(db);
  const mcp = createAgentMcpRepository(db);
  const endpoint = `https://${env.PUBLIC_HOST ?? new URL(request.url).host}/mcp`;

  const agentGate = async (m: RegExpMatchArray) => {
    const orgId = parsePublicId(m[1], "org");
    const projectId = parsePublicId(m[2], "prj");
    if (!orgId || !projectId || !(await repo.projectInOrg(orgId, projectId))) return null;
    return (await authorize(env, actor, "agent.mcp.manage", { orgId, projectId }, requestId)) ? { orgId, projectId } : null;
  };
  const orgGate = async (m: RegExpMatchArray) => {
    const orgId = parsePublicId(m[1], "org");
    return orgId && (await authorize(env, actor, "provider_key.manage", { orgId }, requestId)) ? orgId : null;
  };
  const audit = (orgId: string, projectId: string | null, type: string, subjectId: string, payload: Record<string, unknown>) =>
    recordAudit(db, { actor, requestId, orgId, ...(projectId ? { projectId } : {}), type, source: "agent-mcp-worker", subjectKind: projectId ? "project" : "organization", subjectId, payload });

  return dispatch(
    request,
    [
      [
        "GET",
        AGENT,
        async (m) => {
          const g = await agentGate(m);
          if (!g) return notFound(requestId);
          const [capabilities, clients, approvals] = await Promise.all([mcp.capabilities(g.orgId, g.projectId), mcp.clientsForAgent(g.orgId, g.projectId), mcp.listApprovals(g.orgId, g.projectId)]);
          const names = new Map(clients.map((c) => [c.id, c.name]));
          return ok(
            {
              endpoint,
              capabilities,
              clients: clients.map(publicClient),
              approvals: approvals.map((a) => ({ id: toPublicId("mca", a.id), client: toPublicId("mcc", a.clientId), clientName: names.get(a.clientId) ?? null, tool: a.tool, input: a.input, requestedAt: a.requestedAt })),
            },
            requestId,
          );
        },
      ],
      [
        "PUT",
        AGENT,
        async (m) => {
          const g = await agentGate(m);
          if (!g) return notFound(requestId);
          const body = await readJson<{ capabilities?: Record<string, unknown> }>(request);
          const modes: Partial<Record<McpCapability, McpMode>> = {};
          const fields: Record<string, string[]> = {};
          for (const [cap, mode] of Object.entries(body?.capabilities ?? {})) {
            if (!MCP_CAPABILITIES.includes(cap as McpCapability)) fields[cap] = ["not a capability"];
            else if (!MODES.includes(mode as McpMode)) fields[cap] = ["off, allow or approve"];
            else modes[cap as McpCapability] = mode as McpMode;
          }
          if (Object.keys(fields).length) return invalid(requestId, fields);
          await mcp.setCapabilities(g.orgId, g.projectId, modes);
          await audit(g.orgId, g.projectId, "agent.mcp.capabilities_changed", g.projectId, { capabilities: modes });
          return ok({ capabilities: await mcp.capabilities(g.orgId, g.projectId) }, requestId);
        },
      ],
      [
        // An agent API key: a headless client acting as this agent, granted by
        // the person creating it. Shown once; only its hash is kept.
        "POST",
        KEYS,
        async (m) => {
          const g = await agentGate(m);
          if (!g) return notFound(requestId);
          const body = await readJson<{ name?: string }>(request);
          const name = String(body?.name ?? "").trim();
          if (!name || name.length > 60) return invalid(requestId, { name: ["a name for the client, up to 60 characters"] });
          const grantedBy = actorUuid(actor);
          if (!grantedBy || actor.subjectType !== "user") return fail("forbidden", "Only a person can create an agent key", 403, requestId);
          const key = `adk_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
          const client = await mcp.createClient({ orgId: g.orgId, name, kind: "key", grantedBy, allAgents: false, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [g.projectId] });
          await audit(g.orgId, g.projectId, "agent.mcp.key_created", client.id, { name, prefix: client.keyPrefix });
          return ok({ client: publicClient(client), key, endpoint }, requestId, 201);
        },
      ],
      [
        "DELETE",
        AGENT_CLIENT,
        async (m) => {
          const g = await agentGate(m);
          const clientId = parsePublicId(m[3], "mcc");
          if (!g || !clientId) return notFound(requestId);
          const done = await mcp.removeAgentFromClient(g.orgId, clientId, g.projectId);
          if (!done) return notFound(requestId);
          await audit(g.orgId, g.projectId, "agent.mcp.client_removed", clientId, { outcome: done });
          return ok({ id: m[3], outcome: done }, requestId);
        },
      ],
      [
        // Decide an ask-first call: the person who connected the client, or
        // an org admin (SR-3, design §4) — the same rule as a Slack card.
        "POST",
        APPROVAL,
        async (m) => {
          const g = await agentGate(m);
          const id = parsePublicId(m[3], "mca");
          if (!g || !id) return notFound(requestId);
          const body = await readJson<{ approved?: boolean }>(request);
          if (typeof body?.approved !== "boolean") return invalid(requestId, { approved: ["true or false"] });
          const d = await decideMcpApproval(env, db, { orgId: g.orgId, projectId: g.projectId, approvalId: id, approved: body.approved, personSubject: actor.subjectId, via: "console", requestId });
          if (!d.ok) return d.code === "not_found" ? notFound(requestId) : fail(d.code, d.message, d.code === "forbidden" ? 403 : 409, requestId);
          return ok({ id: m[3], status: d.status, ...(d.status === "approved" ? { result: d.result } : {}) }, requestId);
        },
      ],
      [
        "GET",
        ORG_RELAYS,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          if (!orgId || !(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
          const relays = await createRelaysRepository(db).listRelays(orgId, { limit: 50 });
          const [clients, agents] = await Promise.all([mcp.listClients(orgId), repo.listAgents(orgId)]);
          const clientName = new Map(clients.map((c) => [c.id, c.name]));
          const agentName = new Map(agents.map((a) => [a.projectId, a.displayName ?? a.name]));
          const openBy = new Map<string, number>();
          if (relays.length) {
            const marks = relays.map((_, i) => `$${i + 1}`).join(", ");
            const counted = await db.execute(`SELECT asked_by, COUNT(*) AS n FROM agent_prompts WHERE status = 'open' AND asked_by IN (${marks}) GROUP BY asked_by`, relays.map((r) => `relay:${r.id}`));
            for (const r of counted.rows) openBy.set(String(r.asked_by), Number(r.n));
          }
          return list(
            relays.map((r) => ({
              id: toPublicId("rly", r.id),
              title: r.title,
              status: r.status,
              statusLine: r.statusLine,
              agent: publicAgentId(r.projectId),
              agentName: agentName.get(r.projectId) ?? null,
              client: toPublicId("mcc", r.clientId),
              clientName: clientName.get(r.clientId) ?? null,
              teamId: r.teamId,
              channelId: r.channelId,
              threadTs: r.threadTs,
              openQuestions: openBy.get(`relay:${r.id}`) ?? 0,
              waiting: Boolean(r.handoverAt),
              lastActivityAt: r.lastEventAt ?? r.createdAt,
              createdAt: r.createdAt,
            })),
            requestId,
          );
        },
      ],
      [
        "GET",
        RELAY_EVENTS,
        async (m) => {
          // Only the person who connected the Claude session that owns the
          // relay reads its answers here, with their own (CLI) session.
          const orgId = parsePublicId(m[1], "org");
          const relayId = parsePublicId(m[2], "rly");
          if (!orgId || !relayId || actor.subjectType !== "user") return notFound(requestId);
          if (!(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
          const relay = await createRelaysRepository(db).getRelayById(relayId);
          if (!relay || relay.orgId !== orgId) return notFound(requestId);
          const client = await mcp.getClient(orgId, relay.clientId);
          if (!client || client.grantedBy !== actorUuid(actor)) return notFound(requestId);
          const url = new URL(request.url);
          const rawCursor = url.searchParams.get("cursor");
          const cursor = rawCursor !== null && /^\d{1,15}$/.test(rawCursor) ? Number(rawCursor) : null;
          if (rawCursor !== null && cursor === null) return invalid(requestId, { cursor: ["a cursor from an earlier call"] });
          const rawHold = Number(url.searchParams.get("hold") ?? "25");
          const holdMs = Number.isFinite(rawHold) ? Math.max(0, Math.min(rawHold, 25)) * 1000 : 25_000;
          return ok(await relayEventsFor(db, relay, { cursor, holdMs }), requestId);
        },
      ],
      [
        "GET",
        ORG_APPROVALS,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          if (!orgId || !(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
          const [approvals, clients] = await Promise.all([mcp.listOrgApprovals(orgId), mcp.listClients(orgId)]);
          const names = new Map(clients.map((c) => [c.id, c.name]));
          return list(approvals.map((a) => ({ id: toPublicId("mca", a.id), client: toPublicId("mcc", a.clientId), clientName: names.get(a.clientId) ?? null, tool: a.tool, input: a.input, requestedAt: a.requestedAt })), requestId);
        },
      ],
      [
        "POST",
        ORG_APPROVAL,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          const id = parsePublicId(m[2], "mca");
          if (!orgId || !id || !(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
          const approval = await mcp.getApproval(orgId, id);
          if (!approval || approval.projectId !== null) return notFound(requestId);
          const body = await readJson<{ approved?: boolean }>(request);
          if (typeof body?.approved !== "boolean") return invalid(requestId, { approved: ["true or false"] });
          const d = await decideMcpApproval(env, db, { orgId, approvalId: id, approved: body.approved, personSubject: actor.subjectId, via: "console", requestId });
          if (!d.ok) return d.code === "not_found" ? notFound(requestId) : fail(d.code, d.message, d.code === "forbidden" ? 403 : 409, requestId);
          return ok({ id: m[2], status: d.status, ...(d.status === "approved" ? { result: d.result } : {}) }, requestId);
        },
      ],
      [
        "GET",
        ORG_CLIENTS,
        async (m) => {
          const orgId = await orgGate(m);
          return orgId ? list((await mcp.listClients(orgId)).map(publicClient), requestId) : notFound(requestId);
        },
      ],
      [
        "DELETE",
        ORG_CLIENT,
        async (m) => {
          const orgId = await orgGate(m);
          const clientId = parsePublicId(m[2], "mcc");
          if (!orgId || !clientId || !(await mcp.revokeClient(orgId, clientId))) return notFound(requestId);
          await audit(orgId, null, "agent.mcp.client_revoked", clientId, {});
          return ok({ id: m[2], revoked: true }, requestId);
        },
      ],
    ],
    requestId,
  );
}
