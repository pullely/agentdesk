import { createAgentMcpRepository, createAgentsRepository, createPromptsRepository, createSlackAdminRepository, createVault, kekRingFromEnv, type McpApproval, type McpClient } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import { authorize, recordAudit, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { isBuilderTool, runBuilderTool } from "./builder.js";
import { publicAgentId, runTool, ToolError } from "./tools.js";
import { RELAY_AGENT_CREATE, startRelay } from "./relays.js";
import { storeChangeLines } from "./store.js";
import { dropSealedSecret } from "./jobs.js";
import { createAgentAsPerson } from "./builder.js";

// agentdesk-slack-relay SR-3 — one way to decide an MCP approval, from the
// console or from a card in the management channel (design §4), and the card
// itself: posted when the approval is asked for, edited to the outcome.

export const CARD_APPROVE = "agentdesk_mcp_approve";
export const CARD_DENY = "agentdesk_mcp_deny";

export type Decision =
  | { ok: true; status: "approved" | "denied"; result?: unknown }
  | { ok: false; code: "not_found" | "forbidden" | "conflict"; message: string };

const uuidOf = (subjectId: string) => {
  const i = subjectId.indexOf("_");
  const hex = i > 0 ? subjectId.slice(i + 1) : subjectId;
  return /^[0-9a-f]{32}$/.test(hex) ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
};

/**
 * Who may decide: the person who connected the client, or an admin of the
 * org (the check that guards the org's Slack connection). Same rule in the
 * console and in Slack.
 */
export async function mayDecide(env: Env, client: McpClient, orgId: string, personSubject: string, requestId: string): Promise<boolean> {
  if (uuidOf(personSubject) === client.grantedBy) return true;
  return authorize(env, { subjectId: personSubject, subjectType: "user" }, "provider_key.manage", { orgId }, requestId);
}

export async function decideMcpApproval(
  env: Env,
  db: SqlExecutor,
  d: { orgId: string; approvalId: string; approved: boolean; personSubject: string; via: "console" | "slack"; requestId: string; projectId?: string },
): Promise<Decision> {
  const repo = createAgentsRepository(db);
  const mcp = createAgentMcpRepository(db);
  const approval = await mcp.getApproval(d.orgId, d.approvalId);
  if (!approval || (d.projectId && approval.projectId !== d.projectId)) return { ok: false, code: "not_found", message: "No such request." };
  const client = await mcp.getClient(d.orgId, approval.clientId);
  if (!client || client.revokedAt) return { ok: false, code: "conflict", message: "That connection was removed." };
  if (approval.status !== "pending") return { ok: false, code: "conflict", message: `Already ${approval.status}.` };
  if (!(await mayDecide(env, client, d.orgId, d.personSubject, d.requestId))) {
    return { ok: false, code: "forbidden", message: `Only the person who connected ${client.name}, or an org admin, can decide this.` };
  }
  const by = uuidOf(d.personSubject);
  const audit = (type: string) =>
    recordAudit(db, { actor: { subjectId: d.personSubject, subjectType: "user" }, requestId: d.requestId, orgId: d.orgId, ...(approval.projectId ? { projectId: approval.projectId } : {}), type, source: "agent-mcp-worker", subjectKind: approval.projectId ? "project" : "organization", subjectId: d.approvalId, payload: { tool: approval.tool, via: d.via } });
  if (!d.approved) {
    if (!(await mcp.decideApproval(d.orgId, d.approvalId, { status: "denied", by, via: d.via }))) return { ok: false, code: "conflict", message: "Already decided." };
    // A denied job_secret_set: its sealed value goes (JB-7).
    await dropSealedSecret(env, d.orgId, approval.input);
    await audit("agent.mcp.call_denied");
    await updateApprovalCard(env, db, { ...approval, status: "denied" }, client, d.personSubject, null);
    return { ok: true, status: "denied" };
  }
  // Claim it first, so a double click cannot run it twice.
  if (!(await mcp.decideApproval(d.orgId, d.approvalId, { status: "approved", by, result: { pending: true }, via: d.via }))) return { ok: false, code: "conflict", message: "Already decided." };
  let result: unknown;
  try {
    if (approval.projectId === null && approval.tool === RELAY_AGENT_CREATE) {
      // SR-6: one approval makes a relay agent for this connection and starts the relay.
      result = await createRelayAgent(env, db, d.orgId, client, approval.input);
    } else if (approval.projectId === null) {
      // An org-level request: creating an agent (SR-4), as the connecting person.
      if (!client.builder) throw new ToolError("That connection can no longer build agents.");
      if (!isBuilderTool(approval.tool)) throw new ToolError("Unknown request.");
      const input = { ...approval.input };
      delete input.change;
      result = await runBuilderTool(env, { repo, orgId: d.orgId, client }, approval.tool, input, { approved: true });
    } else {
      const project = await repo.projectInOrg(d.orgId, approval.projectId);
      if (!project) throw new ToolError("That agent no longer exists.");
      if (isBuilderTool(approval.tool)) {
        // A tool or channel change (AD-38): applied as the connecting person,
        // and only while the connection still holds the builder permission.
        if (!client.builder) throw new ToolError("That connection can no longer build agents.");
        const input = { ...approval.input };
        delete input.change;
        result = await runBuilderTool(env, { repo, orgId: d.orgId, client }, approval.tool, { ...input, agent: publicAgentId(approval.projectId) }, { approved: true });
      } else if (approval.tool === "relay_start") {
        // One approval for the whole relay (SR-5): its later posts stay in its thread.
        result = await startRelay(env, { repo, mcp, db, orgId: d.orgId, client }, { projectId: approval.projectId, publicId: publicAgentId(approval.projectId), name: project.name, slug: project.slug }, approval.input);
      } else {
        result = await runTool(
          env,
          { repo, mcp, prompts: createPromptsRepository(db), orgId: d.orgId, client, agents: [] },
          { projectId: approval.projectId, publicId: publicAgentId(approval.projectId), name: project.name, slug: project.slug },
          approval.tool,
          approval.input,
          { approved: true },
        );
      }
    }
  } catch (e) {
    result = { error: e instanceof ToolError ? e.message : "The call failed." };
  }
  await db.execute(`UPDATE agent_mcp_approvals SET result_json = $3 WHERE org_id = $1 AND id = $2`, [d.orgId, d.approvalId, JSON.stringify(result)]);
  await audit("agent.mcp.call_approved");
  await updateApprovalCard(env, db, { ...approval, status: "approved" }, client, d.personSubject, result);
  return { ok: true, status: "approved", result };
}

// ── The card ─────────────────────────────────────────────────

const slackApi = (env: Env) => (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");

async function slack(env: Env, token: string, method: string, body: Record<string, unknown>): Promise<{ ok?: boolean; ts?: string; error?: string }> {
  const res = await fetch(`${slackApi(env)}${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
  return (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean; ts?: string; error?: string };
}

/** The shared app's bot in the workspace of the org's management channel. */
async function managementVoice(env: Env, db: SqlExecutor, orgId: string): Promise<{ token: string; channelId: string } | null> {
  const channel = await createSlackAdminRepository(db).managementChannel(orgId);
  if (!channel) return null;
  const repo = createAgentsRepository(db);
  const inst = (await repo.listInstallations(orgId)).find((i) => i.teamId === channel.teamId && i.mode === "shared" && i.status === "active");
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!inst?.botTokenSecretId || !ring) return null;
  const token = await createVault(repo, ring).get(orgId, inst.botTokenSecretId);
  return token ? { token, channelId: channel.channelId } : null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What the request would do, in lines a person can check. */
export function requestLines(a: Pick<McpApproval, "tool" | "input">): string[] {
  const change = a.input.change;
  if (Array.isArray(change) && change.every((l) => typeof l === "string")) return change as string[];
  const store = storeChangeLines(a.tool, a.input);
  if (store) return store;
  if (a.tool === "message_post") return [`Post in <#${String(a.input.channel ?? "")}>: “${clip(String(a.input.text ?? ""), 300)}”`];
  if (a.tool === "reaction_add") return [`React :${String(a.input.name ?? "")}: in <#${String(a.input.channel ?? "")}>`];
  const keys = Object.keys(a.input).filter((k) => k !== "agent");
  return keys.length ? [clip(keys.map((k) => `${k}: ${JSON.stringify(a.input[k])}`).join(", "), 400)] : [];
}

export function reviewUrl(env: Env, a: Pick<McpApproval, "id" | "orgId" | "projectId">): string | null {
  if (!env.CONSOLE_URL) return null;
  const q = new URLSearchParams({ org: toPublicId("org", a.orgId), ...(a.projectId ? { agent: publicAgentId(a.projectId) } : {}), approval: toPublicId("mca", a.id) });
  return `${env.CONSOLE_URL.replace(/\/$/, "")}/review/approval?${q.toString()}`;
}

export function cardBlocks(env: Env, a: Pick<McpApproval, "id" | "orgId" | "projectId" | "tool" | "input">, clientName: string, agentName: string): unknown[] {
  const lines = requestLines(a);
  const value = JSON.stringify({ a: a.id });
  const review = reviewUrl(env, a);
  return [
    { type: "section", text: { type: "mrkdwn", text: `*${clientName}* (MCP) asks to run \`${a.tool}\` on *${agentName}*` } },
    ...(lines.length ? [{ type: "section", text: { type: "mrkdwn", text: lines.map((l) => `• ${l}`).join("\n").slice(0, 2900) } }] : []),
    {
      type: "actions",
      elements: [
        { type: "button", action_id: CARD_APPROVE, text: { type: "plain_text", text: "Approve" }, style: "primary", value },
        { type: "button", action_id: CARD_DENY, text: { type: "plain_text", text: "Deny" }, style: "danger", value },
        ...(review ? [{ type: "button", action_id: "agentdesk_mcp_review", text: { type: "plain_text", text: "Review in agentdesk" }, url: review }] : []),
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "Only the person who connected this client, or an agentdesk admin with a linked Slack account, can decide." }] },
  ];
}

/** Post the card for a new approval; nothing happens without a management channel. */
export async function postApprovalCard(env: Env, db: SqlExecutor, approval: McpApproval, client: McpClient, agentName: string): Promise<void> {
  try {
    const voice = await managementVoice(env, db, approval.orgId);
    if (!voice) return;
    const posted = await slack(env, voice.token, "chat.postMessage", {
      channel: voice.channelId,
      text: `${client.name} asks to run ${approval.tool} on ${agentName}`,
      blocks: cardBlocks(env, approval, client.name, agentName),
      unfurl_links: false,
    });
    if (posted.ok && posted.ts) await createAgentMcpRepository(db).setApprovalCard(approval.orgId, approval.id, voice.channelId, posted.ts);
  } catch (e) {
    console.error("agent-mcp: approval card not posted", (e as Error).message);
  }
}

/** Replace the card's buttons with the outcome. */
async function updateApprovalCard(env: Env, db: SqlExecutor, approval: McpApproval, client: McpClient, personSubject: string, result: unknown): Promise<void> {
  if (!approval.cardChannelId || !approval.cardTs) return;
  try {
    const voice = await managementVoice(env, db, approval.orgId);
    if (!voice) return;
    const slackUser = await db.execute(`SELECT slack_user_id FROM slack_person_links WHERE org_id = $1 AND person_id = $2 LIMIT 1`, [approval.orgId, personSubject]);
    const who = slackUser.rows[0] ? `<@${String(slackUser.rows[0].slack_user_id)}>` : "someone in agentdesk";
    const failed = result && typeof result === "object" && "error" in (result as object) ? ` · it failed: ${String((result as { error: unknown }).error)}` : "";
    const outcome = approval.status === "approved" ? `✅ Approved by ${who}${failed}` : `❌ Denied by ${who}`;
    const lines = requestLines(approval);
    await slack(env, voice.token, "chat.update", {
      channel: approval.cardChannelId,
      ts: approval.cardTs,
      text: `${client.name}: ${approval.tool} — ${outcome}`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${client.name}* (MCP) asked to run \`${approval.tool}\`` } },
        ...(lines.length ? [{ type: "section", text: { type: "mrkdwn", text: lines.map((l) => `• ${l}`).join("\n").slice(0, 2900) } }] : []),
        { type: "context", elements: [{ type: "mrkdwn", text: outcome }] },
      ],
    });
  } catch (e) {
    console.error("agent-mcp: approval card not updated", (e as Error).message);
  }
}

/**
 * SR-6: the relay bundle. As the connecting person: a blank agent, bound to
 * the channel with trigger "relay" (present, never answering), granted to this
 * connection with posting allowed; then the relay itself when a title was given.
 */
async function createRelayAgent(env: Env, db: SqlExecutor, orgId: string, client: McpClient, input: Record<string, unknown>): Promise<unknown> {
  const repo = createAgentsRepository(db);
  const mcp = createAgentMcpRepository(db);
  const name = String(input.name ?? "").trim().slice(0, 80);
  const channel = String(input.channel ?? "");
  const teamId = String(input.teamId ?? "");
  if (!name || !channel || !teamId) throw new ToolError("The request is incomplete.");
  const created = await createAgentAsPerson(env, { repo, orgId, client }, name, `Relays Claude sessions in <#${channel}>.`);
  const projectId = created.id.startsWith("prj_") ? created.id.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") : created.id;
  await repo.replaceBindings(orgId, projectId, [{ teamId, channelId: channel, runs: "published", trigger: "relay", commandSlug: null }]);
  if (!client.allAgents) await mcp.addAgentToClient(orgId, client.id, projectId);
  await mcp.setCapabilities(orgId, projectId, { "slack.post": "allow" });
  const agent = { projectId, publicId: publicAgentId(projectId), name, slug: "" };
  const out: Record<string, unknown> = { agent: agent.publicId, name, channel };
  if (typeof input.title === "string" && input.title) {
    Object.assign(out, await startRelay(env, { repo, mcp, db, orgId, client }, agent, { channel, title: input.title }));
  } else {
    out.next = "Call relay_start with this agent and channel.";
  }
  return out;
}
