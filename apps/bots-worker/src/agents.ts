import { BUILTIN_SERVER_ID } from "@saas/agent-core/refs";
import { createAgentMcpRepository, type AgentsRepository, type GrantRow, type SlackBinding } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import { actorUuid, authorize, fail, invalid, list, notFound, ok, parsePublicId, readJson, recordAudit, toPublicId, type Actor } from "@saas/worker-kit";
import type { Env } from "./env.js";

// Agents (AD-14): the product's unit. An agent is a bot backed by a hidden
// Cirrus project — created through projects-worker so its plan limit and
// audit apply, archived with it — and has a draft and published versions,
// no environments. Templates give a new agent its first instructions and
// grants.

export interface AgentTemplateDef {
  id: string;
  name: string;
  description: string;
  tools: string;
  prompt: string;
  grants: { serverName: string; toolName: string; mode: GrantRow["mode"] }[];
}

// The starter agents (AD-25). Each prompt says who the agent is, what it
// does first, what it never does, and how long to be — the platform's own
// rules (secrets, untrusted content, policy denials) always come first and
// are not repeated here.
export const TEMPLATES: AgentTemplateDef[] = [
  {
    id: "sre",
    name: "On-call copilot",
    description: "Explains failing runs and deploys, and files issues when asked.",
    tools: "Orun runs · GitHub · Linear",
    prompt: [
      "You are {{bot_name}}, the on-call copilot for the platform team.",
      "When someone asks about a failure: look at the latest runs and their logs first, then recent deploys and related issues. Say what failed, the most likely cause, and the one next step — in that order.",
      "Quote the log line or link the run you relied on. If the evidence is thin, say so instead of guessing.",
      "File an issue only when the person asks for one; draft its title and body in the thread first.",
      "Keep answers under 8 lines. Use the team's words for services and environments.",
    ].join("\n"),
    grants: [
      { serverName: "orun", toolName: "*", mode: "allow" },
      { serverName: "github", toolName: "*", mode: "allow" },
      { serverName: "linear", toolName: "*", mode: "approve" },
    ],
  },
  {
    id: "support",
    name: "Support triage",
    description: "Summarises new support messages and finds similar past issues.",
    tools: "GitHub · Web search",
    prompt: [
      "You are {{bot_name}}, who helps the support team triage.",
      "For each request: summarise the customer's problem in one line, say how urgent it looks and why, then list up to three similar past issues with links.",
      "Suggest a reply the support team can send, in a friendly, plain tone. Mark it clearly as a draft — never send anything to a customer yourself.",
      "Do not promise fixes, dates or refunds. If you cannot tell what the customer needs, say what to ask them.",
    ].join("\n"),
    grants: [
      { serverName: "github", toolName: "*", mode: "allow" },
      { serverName: BUILTIN_SERVER_ID, toolName: "searchWeb", mode: "allow" },
    ],
  },
  {
    id: "docs",
    name: "Docs Q&A",
    description: "Answers product questions from your docs, citing the page.",
    tools: "Web search",
    prompt: [
      "You are {{bot_name}}. Answer questions about the product from its documentation only.",
      "Cite the page you used for every answer. If two pages disagree, say so and cite both.",
      "If the docs do not cover the question, say that plainly and suggest who might know — do not fill the gap from memory.",
      "Answer in a few sentences, then a short example if one helps.",
    ].join("\n"),
    grants: [{ serverName: BUILTIN_SERVER_ID, toolName: "searchWeb", mode: "allow" }],
  },
  {
    id: "release",
    name: "Release notes",
    description: "Turns merged pull requests into release notes people want to read.",
    tools: "GitHub",
    prompt: [
      "You are {{bot_name}}, who writes release notes.",
      "When asked for notes, read the merged pull requests in the range the person gives (ask if they gave none).",
      "Group changes into New, Improved and Fixed. Write each as one line in the user's terms — what they can now do, not how it was built — and link the pull request.",
      "Leave out internal-only changes unless asked. Never invent a change that is not in a pull request.",
    ].join("\n"),
    grants: [{ serverName: "github", toolName: "*", mode: "allow" }],
  },
  // SR-8 (agentdesk-slack-relay): speaks for Claude sessions in their relay threads; never answers by itself.
  {
    id: "relay",
    name: "Claude relay",
    description: "Posts a Claude session's progress and questions in Slack, and brings the answers back.",
    tools: "No tools: it relays",
    prompt: "",
    grants: [],
  },
  { id: "blank", name: "Start from scratch", description: "Your own instructions and tools.", tools: "No tools yet", prompt: "", grants: [] },
];

const AGENTS = /^\/v1\/organizations\/([^/]+)\/agents$/;
const AGENT = /^\/v1\/organizations\/([^/]+)\/agents\/([^/]+)$/;
const TEMPLATES_RE = /^\/v1\/organizations\/([^/]+)\/agent-templates$/;

export const isAgentsRoute = (p: string) => AGENTS.test(p) || AGENT.test(p) || TEMPLATES_RE.test(p);

const publicBinding = (b: SlackBinding) => ({ teamId: b.teamId, channelId: b.channelId, runs: b.runs, trigger: b.trigger, commandSlug: b.commandSlug });

export function agentRoutes(env: Env, repo: AgentsRepository, db: SqlExecutor, actor: Actor, requestId: string, request: Request): [string, RegExp, (m: RegExpMatchArray) => Promise<Response>][] {
  const orgOf = (m: RegExpMatchArray) => parsePublicId(m[1], "org");

  return [
    [
      "GET",
      TEMPLATES_RE,
      async (m) => {
        const orgId = orgOf(m);
        if (!orgId || !(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
        return list(TEMPLATES.map((t) => ({ id: t.id, name: t.name, description: t.description, tools: t.tools })), requestId);
      },
    ],
    [
      "GET",
      AGENTS,
      async (m) => {
        const orgId = orgOf(m);
        if (!orgId || !(await authorize(env, actor, "project.list", { orgId }, requestId))) return notFound(requestId);
        const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const [agents, runs, bindings] = await Promise.all([repo.listAgents(orgId), repo.runsSince(orgId, weekAgo), repo.listBindings(orgId)]);
        const out = await Promise.all(
          agents.map(async (a) => {
            const grants = await repo.listGrants(orgId, a.projectId);
            return {
              id: toPublicId("prj", a.projectId),
              name: a.displayName ?? a.name,
              avatarUrl: a.avatarUrl,
              description: a.description,
              status: a.publishedVersion ? "live" : "draft",
              draftVersion: a.draftVersion,
              publishedVersion: a.publishedVersion,
              hasUnpublishedChanges: a.draftVersion !== null,
              channels: bindings.filter((b) => b.projectId === a.projectId).map(publicBinding),
              toolsGranted: grants.filter((g) => g.mode !== "deny").length,
              runsThisWeek: runs[a.projectId] ?? 0,
              createdAt: a.createdAt,
            };
          }),
        );
        return list(out, requestId);
      },
    ],
    ["POST", AGENTS, (m) => createAgent(env, repo, db, actor, requestId, m[1]!, request)],
    ["DELETE", AGENT, (m) => deleteAgent(env, repo, db, actor, requestId, m[1]!, m[2]!)],
  ];
}

/** POST /agents and DELETE /agents/{id} need the request; built per call. */
export async function createAgent(env: Env, repo: AgentsRepository, db: SqlExecutor, actor: Actor, requestId: string, orgPublic: string, request: Request): Promise<Response> {
  const orgId = parsePublicId(orgPublic, "org");
  if (!orgId) return notFound(requestId);
  if (!env.PROJECTS_WORKER) return fail("internal_error", "Service unavailable", 503, requestId);
  const body = await readJson<{ name?: string; template?: string; channel?: { teamId?: string; channelId?: string; trigger?: string; commandSlug?: string } }>(request);
  const name = String(body?.name ?? "").trim();
  const template = TEMPLATES.find((t) => t.id === (body?.template ?? "blank"));
  const fields: Record<string, string[]> = {};
  if (!name || name.length > 80) fields.name = ["1–80 characters"];
  if (!template) fields.template = [`one of ${TEMPLATES.map((t) => t.id).join(", ")}`];
  const ch = body?.channel;
  if (ch) {
    const teams = new Set((await repo.listInstallations(orgId)).filter((i) => i.status === "active").map((i) => i.teamId));
    if (!ch.teamId || !teams.has(ch.teamId)) fields.channel = ["a Slack workspace connected to this organization"];
    else if (!["mention", "all", "dm", "command", "relay"].includes(String(ch.trigger))) fields.channel = ["trigger is mention, all, dm, command or relay"];
    else if ((ch.trigger === "mention" || ch.trigger === "all" || ch.trigger === "relay") && !/^[CG][A-Z0-9]{4,}$/.test(ch.channelId ?? "")) fields.channel = ["a channel id (C…)"];
  }
  if (Object.keys(fields).length) return invalid(requestId, fields);

  // The hidden project: projects-worker authorises project.create and applies
  // the plan's limit (the agents-per-plan limit), and audits it.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "agent";
  const res = await env.PROJECTS_WORKER.fetch(`https://projects.internal/v1/organizations/${orgPublic}/projects`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": requestId,
      "x-actor-subject-id": actor.subjectId,
      "x-actor-subject-type": actor.subjectType,
      ...(actor.email ? { "x-actor-email": actor.email } : {}),
    },
    body: JSON.stringify({ name, slug: `${slug}-${crypto.randomUUID().slice(0, 4)}` }),
  });
  const created = (await res.json().catch(() => null)) as { data?: { project?: { id?: string } }; error?: { code?: string; message?: string } } | null;
  if (!res.ok || !created?.data?.project?.id) {
    return fail(created?.error?.code ?? "agent_not_created", created?.error?.message ?? "The agent could not be created", res.status >= 400 ? res.status : 502, requestId);
  }
  const projectPublic = created.data.project.id;
  const projectId = parsePublicId(projectPublic, "prj")!;
  await repo.upsertProfile({ orgId, projectId, displayName: name, description: template!.description });
  await repo.updateDraft(orgId, projectId, { systemPrompt: template!.prompt, params: { temperature: 0.3, maxSteps: 8 } }, actorUuid(actor));
  // Template grants: built-ins always; connector grants for servers the org has, by name.
  const servers = await repo.listServers(orgId);
  const grants: GrantRow[] = [];
  for (const g of template!.grants) {
    if (g.serverName === BUILTIN_SERVER_ID) grants.push({ serverId: BUILTIN_SERVER_ID, toolName: g.toolName, mode: g.mode });
    else {
      const s = servers.find((x) => x.name === g.serverName);
      if (s) grants.push({ serverId: s.id, toolName: g.toolName, mode: g.mode });
    }
  }
  if (grants.length) await repo.replaceGrants(orgId, projectId, grants, actorUuid(actor));
  if (ch && ch.teamId) {
    try {
      await repo.replaceBindings(orgId, projectId, [
        {
          teamId: ch.teamId,
          channelId: ch.trigger === "dm" || ch.trigger === "command" ? "" : String(ch.channelId),
          runs: "published",
          trigger: ch.trigger as SlackBinding["trigger"],
          commandSlug: ch.trigger === "command" ? String(ch.commandSlug ?? slug).toLowerCase() : null,
        },
      ]);
    } catch {
      // The channel is taken by another agent; the agent exists without it.
    }
  }
  // A relay agent exists to post for MCP sessions in their own threads (SR-8).
  if (template!.id === "relay") await createAgentMcpRepository(db).setCapabilities(orgId, projectId, { "slack.post": "allow" });
  await recordAudit(db, { actor, requestId, orgId, projectId, type: "agent.created", source: "bots-worker", subjectKind: "project", subjectId: projectId, payload: { template: template!.id, grants: grants.length } });
  return ok({ id: projectPublic, name, template: template!.id, status: "draft" }, requestId, 201);
}

export async function deleteAgent(env: Env, repo: AgentsRepository, db: SqlExecutor, actor: Actor, requestId: string, orgPublic: string, agentPublic: string): Promise<Response> {
  const orgId = parsePublicId(orgPublic, "org");
  const projectId = parsePublicId(agentPublic, "prj");
  if (!orgId || !projectId || !env.PROJECTS_WORKER) return notFound(requestId);
  if (!(await authorize(env, actor, "bot.publish", { orgId, projectId }, requestId))) return notFound(requestId);
  const res = await env.PROJECTS_WORKER.fetch(`https://projects.internal/v1/organizations/${orgPublic}/projects/${agentPublic}`, {
    method: "DELETE",
    headers: { "x-request-id": requestId, "x-actor-subject-id": actor.subjectId, "x-actor-subject-type": actor.subjectType },
  });
  if (!res.ok) return fail("agent_not_deleted", "The agent could not be deleted", res.status, requestId);
  // It stops answering at once: its channels are released.
  await repo.removeBindings(orgId, projectId);
  await recordAudit(db, { actor, requestId, orgId, projectId, type: "agent.deleted", source: "bots-worker", subjectKind: "project", subjectId: projectId, payload: {} });
  return ok({ id: agentPublic, deleted: true }, requestId);
}

