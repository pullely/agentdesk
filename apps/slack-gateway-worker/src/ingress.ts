import { answeredBlocks, clickTurnText, parsePromptValue, PROMPT_ACTION_ID } from "@saas/agent-core/prompts";
import { isValidSlackRequest } from "@saas/agent-core/slack";
import { handleApprovalCardClick, handleLinkCommand } from "./management.js";
import { applyControl, controlWord, tellPrivately } from "./relay-care.js";
import { createAgentMcpRepository, createAgentsRepository, createPromptsRepository, createRelaysRepository, createVault, kekRingFromEnv, type SlackInstallation } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { reportPromptAnswer } from "./job-events.js";
import { checkQuota, monthOf, overQuotaText, type QuotaVerdict } from "./quota.js";

// THE PUBLIC INGRESS — Slack's Events API, slash commands and interactivity.
// Order, every request: read the raw body → find the installation by
// (api_app_id, team_id) → verify the HMAC with THAT app's signing secret
// (the shared app's Worker secret, a BYO app's from the vault) → only then
// parse and act. Acknowledge within Slack's 3 s: the turn is handed to the
// thread's ThreadAgent, which persists it and returns at once.

const text = (s: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(s, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

interface Envelope {
  type?: string;
  challenge?: string;
  api_app_id?: string;
  team_id?: string;
  event_id?: string;
  authorizations?: { team_id?: string }[];
  event?: {
    type?: string;
    subtype?: string;
    user?: string;
    bot_id?: string;
    bot_profile?: unknown;
    text?: string;
    channel?: string;
    channel_type?: string;
    ts?: string;
    thread_ts?: string;
  };
}

function peekIds(raw: string, contentType: string | null): { apiAppId: string | undefined; teamId: string | undefined } {
  try {
    if (contentType?.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(raw);
      const payload = form.get("payload");
      if (payload) {
        const p = JSON.parse(payload) as { api_app_id?: string; team?: { id?: string } };
        return { apiAppId: p.api_app_id, teamId: p.team?.id };
      }
      return { apiAppId: form.get("api_app_id") ?? undefined, teamId: form.get("team_id") ?? undefined };
    }
    const j = JSON.parse(raw) as Envelope;
    return { apiAppId: j.api_app_id, teamId: j.team_id ?? j.authorizations?.[0]?.team_id };
  } catch {
    return { apiAppId: undefined, teamId: undefined };
  }
}

async function signingSecretFor(env: Env, inst: SlackInstallation | null): Promise<string | null> {
  if (inst && inst.mode === "byo" && inst.signingSecretId) {
    const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
    if (!ring || !env.PLATFORM_DB) return null;
    return createVault(createAgentsRepository(createSqlExecutor(env.PLATFORM_DB)), ring).get(inst.orgId, inst.signingSecretId);
  }
  // The shared app — or a request with no installation yet (url_verification).
  if (inst && env.SLACK_APP_ID && inst.apiAppId !== env.SLACK_APP_ID) return null;
  return env.SLACK_SIGNING_SECRET ?? null;
}

/** An agent's own app before its first install (AD-17): its own signing secret. */
async function agentAppSecret(env: Env, apiAppId: string | undefined): Promise<string | null> {
  if (!apiAppId || !env.PLATFORM_DB) return null;
  const repo = createAgentsRepository(createSqlExecutor(env.PLATFORM_DB));
  const app = await repo.getAgentAppById(apiAppId);
  const ring = app ? kekRingFromEnv(env as unknown as Record<string, unknown>) : null;
  return app && ring ? createVault(repo, ring).get(app.orgId, app.signingSecretId) : null;
}

/** Verify a Slack request; answers the installation it belongs to (or null for url_verification). */
async function verify(request: Request, env: Env, raw: string) {
  if (!env.PLATFORM_DB) return { ok: false as const, response: text("Service unavailable", 503) };
  const repo = createAgentsRepository(createSqlExecutor(env.PLATFORM_DB));
  const ids = peekIds(raw, request.headers.get("content-type"));
  const inst = ids.apiAppId && ids.teamId ? await repo.getInstallation(ids.apiAppId, ids.teamId) : null;
  const secret = (!inst && ids.apiAppId && ids.apiAppId !== env.SLACK_APP_ID ? await agentAppSecret(env, ids.apiAppId) : null) ?? (await signingSecretFor(env, inst));
  if (!secret) return { ok: false as const, response: text("slack_not_configured", 503) };
  const valid = await isValidSlackRequest({
    signingSecret: secret,
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    rawBody: raw,
  });
  if (!valid) return { ok: false as const, response: text("Invalid request", 401) };
  return { ok: true as const, inst, repo };
}

export async function handleEvents(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await request.text();
  const v = await verify(request, env, raw);
  if (!v.ok) return v.response;

  let body: Envelope;
  try {
    body = JSON.parse(raw) as Envelope;
  } catch {
    return text("Invalid request", 400);
  }
  if (body.type === "url_verification") return text(String(body.challenge ?? ""));
  if (body.type !== "event_callback" || !body.event) return text("Invalid request", 400);

  // A retry is the same event again: acknowledged, not answered twice.
  if (request.headers.get("x-slack-retry-num")) return text("ok", 200, { "x-slack-no-retry": "1" });

  const inst = v.inst;
  const event = body.event;
  if (!inst || inst.status !== "active") return text("ok");

  if (event.type === "app_uninstalled" || event.type === "tokens_revoked") {
    ctx.waitUntil(v.repo.revokeInstallation(inst.apiAppId, inst.teamId).then(() => undefined));
    return text("ok");
  }

  // Never answer a bot (ourselves included) or an edit/join/etc.
  if (event.bot_id || event.bot_profile || event.subtype || !event.user || !event.channel || !event.ts) return text("ok");
  if (inst.botUserId && event.user === inst.botUserId) return text("ok");

  // SR-5: a reply in a relay's thread is the relay's, for the MCP session
  // that owns it: recorded as an event and never answered by an agent.
  if (event.thread_ts && (event.type === "message" || event.type === "app_mention") && event.channel_type !== "im" && env.PLATFORM_DB) {
    const relays = createRelaysRepository(createSqlExecutor(env.PLATFORM_DB));
    const relay = await relays.relayForThread(inst.teamId, event.channel, event.thread_ts);
    if (relay && relay.orgId === inst.orgId) {
      // SR-7: stop, pause, resume or status from the people in the thread.
      const word = controlWord(event.text);
      const added = await relays.addEvent({ relayId: relay.id, kind: word ? "control" : "reply", slackUser: event.user, text: word ?? (event.text ?? "").slice(0, 4000), ts: event.ts });
      if (word && added) {
        const db = createSqlExecutor(env.PLATFORM_DB);
        const note = await applyControl(db, relay, word);
        ctx.waitUntil(tellPrivately(env, db, inst.orgId, inst.teamId, event.channel, event.user, event.thread_ts, note).catch(() => undefined));
      }
      return text("ok");
    }
  }

  let trigger: "mention" | "dm" | "all" | null = null;
  if (event.type === "app_mention") trigger = "mention";
  else if (event.type === "message" && event.channel_type === "im") trigger = "dm";
  else if (event.type === "message") trigger = "all";
  if (!trigger) return text("ok");

  // Which bot answers here. A BYO app is one bot; the shared app routes by binding.
  let projectId: string | null = null;
  let runs: "draft" | "published" = "published";
  if (inst.mode === "byo" && inst.projectId) {
    projectId = inst.projectId;
    const b = await v.repo.resolveBinding(inst.orgId, inst.teamId, trigger === "dm" ? "" : event.channel, trigger);
    if (b) runs = b.runs;
    else if (trigger === "all") return text("ok");
  } else {
    const b = await v.repo.resolveBinding(inst.orgId, inst.teamId, trigger === "dm" ? "" : event.channel, trigger);
    if (!b) return text("ok");
    projectId = b.projectId;
    runs = b.runs;
  }
  // A plain channel message with only a mention binding is the app_mention's job.
  if (trigger === "all" && inst.botUserId && event.text?.includes(`<@${inst.botUserId}>`)) return text("ok");
  if (!inst.botTokenSecretId) return text("ok");

  // Where the agent is present, for its MCP clients (AD-20): metadata only,
  // never the text. Kept 30 days.
  if (env.PLATFORM_DB) {
    const inbox = createAgentMcpRepository(createSqlExecutor(env.PLATFORM_DB));
    const kind = trigger === "mention" ? "mention" : trigger === "dm" ? "dm" : event.thread_ts ? "reply" : "message";
    ctx.waitUntil(
      inbox
        .recordInbox({ orgId: inst.orgId, projectId: projectId!, teamId: inst.teamId, channelId: event.channel, ts: event.ts, threadTs: event.thread_ts ?? event.ts, author: event.user, kind })
        .then(() => (Math.random() < 0.02 ? inbox.pruneInbox(inst.orgId, new Date(Date.now() - 30 * 86400_000).toISOString()) : undefined))
        .catch(() => undefined),
    );
  }

  // The org's plan (AD-19): past its monthly runs or AI tokens, no run — and
  // the person who asked is told, once this month.
  const verdict = await checkQuota(env, v.repo, inst.orgId, toPublicId("org", inst.orgId));
  if (!verdict.ok) {
    ctx.waitUntil(tellOverQuota(env, v.repo, inst, event.channel, event.user, event.thread_ts ?? event.ts, verdict).catch(() => undefined));
    return text("ok");
  }

  await handOff(env, ctx, {
    orgId: inst.orgId,
    projectId: projectId!,
    env: runs === "draft" ? "stage" : "prod",
    runs,
    apiAppId: inst.apiAppId,
    teamId: inst.teamId,
    channelId: event.channel,
    threadTs: event.thread_ts ?? event.ts,
    eventTs: event.ts,
    slackUserId: event.user,
    text: event.text ?? "",
    botUserId: inst.botUserId,
    botTokenSecretId: inst.botTokenSecretId,
  });
  return text("ok");
}

/** /slack/commands — `/agent <bot> <question>` starts a thread with that bot. */
export async function handleCommand(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await request.text();
  const v = await verify(request, env, raw);
  if (!v.ok) return v.response;
  const form = new URLSearchParams(raw);
  const inst = v.inst;
  if (!inst || inst.status !== "active" || !inst.botTokenSecretId) return Response.json({ response_type: "ephemeral", text: "agentdesk is not connected to this workspace." });
  const [slug, ...rest] = (form.get("text") ?? "").trim().split(/\s+/);
  // SR-2: `/agent link` links this Slack account to an agentdesk person.
  if (slug?.toLowerCase() === "link" && rest.length === 0 && form.get("user_id")) return handleLinkCommand(env, inst, form.get("user_id")!);
  const question = rest.join(" ").trim();
  if (!slug || !question) return Response.json({ response_type: "ephemeral", text: "Usage: /agent <bot> <question>" });
  const binding = await v.repo.resolveCommand(inst.orgId, inst.teamId, slug.toLowerCase());
  if (!binding) return Response.json({ response_type: "ephemeral", text: `No bot called "${slug}" answers in this workspace.` });
  const channel = form.get("channel_id") ?? "";
  const user = form.get("user_id") ?? "";
  const verdict = await checkQuota(env, v.repo, inst.orgId, toPublicId("org", inst.orgId));
  if (!verdict.ok) return Response.json({ response_type: "ephemeral", text: overQuotaText(verdict) });

  // A slash command has no message to thread on: post the question as the
  // thread's root (as the bot), and hand the turn to that thread's agent.
  ctx.waitUntil(
    (async () => {
      const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
      const token = ring ? await createVault(v.repo, ring).get(inst.orgId, inst.botTokenSecretId!) : null;
      if (!token) return;
      const api = (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");
      const res = await fetch(`${api}chat.postMessage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel, text: `<@${user}> asked: ${question}` }),
      });
      const posted = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string };
      if (!posted.ok || !posted.ts) return;
      await handOff(env, ctx, {
        orgId: inst.orgId,
        projectId: binding.projectId,
        env: binding.runs === "draft" ? "stage" : "prod",
        runs: binding.runs,
        apiAppId: inst.apiAppId,
        teamId: inst.teamId,
        channelId: channel,
        threadTs: posted.ts,
        eventTs: posted.ts,
        slackUserId: user,
        text: question,
        botUserId: inst.botUserId,
        botTokenSecretId: inst.botTokenSecretId!,
      });
    })(),
  );
  return Response.json({ response_type: "ephemeral", text: "On it — I'll answer in a thread." });
}

interface BlockActions {
  type?: string;
  user?: { id?: string; name?: string; username?: string };
  team?: { id?: string };
  response_url?: string;
  actions?: { action_id?: string; value?: string; action_ts?: string }[];
}

/**
 * /slack/interactivity — Approve / Deny on an "ask first" call (AD-8).
 * Verified like every request; the button's thread must belong to this
 * installation's org and workspace, so one tenant's button can never reach
 * another tenant's thread. Acked at once; the thread resumes on its alarm.
 */
export async function handleInteractivity(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await request.text();
  const v = await verify(request, env, raw);
  if (!v.ok) return v.response;
  const inst = v.inst;
  if (!inst || inst.status !== "active") return text("");
  let payload: BlockActions;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "{}") as BlockActions;
  } catch {
    return text("Invalid request", 400);
  }
  if (payload.type !== "block_actions") return text("");
  const promptAction = payload.actions?.find((a) => a.action_id?.startsWith(PROMPT_ACTION_ID));
  if (promptAction) {
    ctx.waitUntil(handlePromptClick(env, ctx, inst, payload, promptAction).catch((e) => console.error("slack-gateway: prompt click failed", (e as Error).message)));
    return text("");
  }
  // SR-3: a card in the management channel.
  const cardAction = payload.actions?.find((a) => a.action_id === "agentdesk_mcp_approve" || a.action_id === "agentdesk_mcp_deny");
  if (cardAction) {
    ctx.waitUntil(handleApprovalCardClick(env, inst, payload, cardAction).catch((e) => console.error("slack-gateway: approval card click failed", (e as Error).message)));
    return text("");
  }
  const action = payload.actions?.find((a) => a.action_id?.startsWith("agentdesk_approval"));
  const user = payload.user?.id;
  if (!action?.value || !user) return text("");
  const decision = parseApprovalValue(action.value);
  if (!decision) return text("Invalid request", 400);
  const parts = decision.thread.split(":");
  if (parts.length !== 5 || parts[0] !== inst.orgId || parts[2] !== inst.teamId) return text("Invalid request", 403);
  if (env.AGENT_RUNTIME) {
    ctx.waitUntil(
      env.AGENT_RUNTIME.fetch("https://agent-runtime.internal/internal/approval", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread: decision.thread, approvalId: decision.approvalId, approved: decision.approved, slackUserId: user }),
      }).then(() => undefined),
    );
  }
  return text("");
}

/** Reply through Slack's response_url: no token needed, scoped to this one click. */
async function respond(url: string | undefined, body: Record<string, unknown>): Promise<void> {
  if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
}

/**
 * A click on a prompt's button (AD-42, design §7c). The button carries only
 * the prompt id and the option's index; the prompt must be this installation's
 * org and workspace. It is answered once (open → answered in one statement,
 * unexpired), by someone allowed; otherwise the clicker is told why, privately,
 * and nothing changes. The answer goes to whoever asked: a turn for the
 * agent's thread, or kept on the prompt for the MCP connection that posted it.
 */
export async function handlePromptClick(
  env: Env,
  ctx: ExecutionContext,
  inst: SlackInstallation,
  payload: BlockActions,
  action: { value?: string; action_ts?: string },
): Promise<"answered" | "invalid" | "not_allowed" | "closed"> {
  const user = payload.user?.id;
  const parsed = action.value ? parsePromptValue(action.value) : null;
  if (!user || !parsed || !env.PLATFORM_DB) return "invalid";
  const db = createSqlExecutor(env.PLATFORM_DB);
  const prompts = createPromptsRepository(db);
  const prompt = await prompts.getPrompt(parsed.promptId);
  if (!prompt || prompt.orgId !== inst.orgId || prompt.teamId !== inst.teamId) return "invalid";
  const option = prompt.options[parsed.index];
  if (!option) return "invalid";
  if (prompt.allowedUsers.length && !prompt.allowedUsers.includes(user)) {
    await respond(payload.response_url, { response_type: "ephemeral", replace_original: false, text: "This question is for someone else, so your answer wasn't recorded." });
    return "not_allowed";
  }
  const answered = await prompts.answerPrompt(prompt.id, { index: parsed.index, label: option.label, value: option.value, by: user });
  if (!answered) {
    const why = prompt.status === "answered" ? "This was already answered." : prompt.status === "cancelled" ? "This question was withdrawn." : "This question has expired.";
    await respond(payload.response_url, { response_type: "ephemeral", replace_original: false, text: `${why} Your click wasn't recorded.` });
    return "closed";
  }
  // Show who chose what, in place of the buttons.
  await respond(payload.response_url, { replace_original: true, text: `${prompt.question} — <@${user}> chose ${option.label}`, blocks: answeredBlocks({ question: prompt.question, label: option.label, user }) });
  // The agent asked: its thread gets the click as its next turn.
  if (answered.askedBy.startsWith("turn:") && answered.threadTs && inst.botTokenSecretId) {
    await handOff(env, ctx, {
      orgId: inst.orgId,
      projectId: answered.projectId,
      env: answered.runs === "draft" ? "stage" : "prod",
      runs: answered.runs,
      apiAppId: inst.apiAppId,
      teamId: inst.teamId,
      channelId: answered.channelId,
      threadTs: answered.threadTs,
      eventTs: action.action_ts ?? `${Date.now() / 1000}`,
      slackUserId: user,
      text: clickTurnText({ user, label: option.label, value: option.value, question: answered.question }),
      botUserId: inst.botUserId,
      botTokenSecretId: inst.botTokenSecretId,
    });
  }
  // A relay asked (SR-5): the click is the relay's next event.
  if (answered.askedBy.startsWith("relay:")) {
    await createRelaysRepository(db).addEvent({ relayId: answered.askedBy.slice("relay:".length), kind: "answer", slackUser: user, text: option.label, promptId: answered.id, ts: action.action_ts ?? null });
  }
  // An MCP client asked: the answer stays on the prompt, for that connection only.
  // The agent's prompt jobs (JB-9): the click is an event for them.
  await reportPromptAnswer(env, {
    orgId: inst.orgId,
    prompt: answered,
    choice: option.value,
    user,
    userName: payload.user?.username ?? payload.user?.name ?? null,
    at: answered.answeredAt ?? new Date().toISOString(),
  });
  return "answered";
}

export function parseApprovalValue(value: string): { thread: string; approvalId: string; approved: boolean } | null {
  try {
    const v = JSON.parse(value) as { t?: unknown; a?: unknown; ok?: unknown };
    if (typeof v.t !== "string" || typeof v.a !== "string" || typeof v.ok !== "boolean") return null;
    return { thread: v.t, approvalId: v.a, approved: v.ok };
  } catch {
    return null;
  }
}

async function handOff(env: Env, ctx: ExecutionContext, turn: Record<string, unknown>): Promise<void> {
  if (!env.AGENT_RUNTIME) return;
  // The ThreadAgent persists the turn and returns; give it most of Slack's
  // 3 s, and let a slow hand-off finish after the ack rather than drop it.
  const call = env.AGENT_RUNTIME.fetch("https://agent-runtime.internal/internal/turn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(turn),
  });
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000));
  const first = await Promise.race([call, timeout]);
  if (first === "timeout") ctx.waitUntil(call.then(() => undefined));
}

/** One ephemeral note per person per month: the org is past its plan. */
async function tellOverQuota(
  env: Env,
  repo: ReturnType<typeof createAgentsRepository>,
  inst: SlackInstallation,
  channel: string,
  user: string,
  threadTs: string,
  verdict: Extract<QuotaVerdict, { ok: false }>,
): Promise<void> {
  if (!(await repo.markQuotaNotice(inst.orgId, monthOf(), user, verdict.key))) return;
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  const token = ring && inst.botTokenSecretId ? await createVault(repo, ring).get(inst.orgId, inst.botTokenSecretId) : null;
  if (!token) return;
  const api = (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");
  await fetch(`${api}chat.postEphemeral`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel, user, thread_ts: threadTs, text: overQuotaText(verdict) }),
  });
}
