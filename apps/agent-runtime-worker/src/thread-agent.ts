import { DurableObject } from "cloudflare:workers";
import type { ModelMessage } from "ai";
import { stripMention, stripReplyFooter, toSlackMrkdwn, type AskChoice } from "@saas/agent-core";
import { normalizeOnly, normalizeOptions, promptBlocks, promptExpiry } from "@saas/agent-core/prompts";
import { createPromptsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import type { Env } from "./env.js";
import { botIdentity, loadBot, repoFor, runTurn, type ConfigChoice, type LoadedBot, type TurnResult } from "./engine.js";
import { slackClient, type SlackClient } from "./slack-api.js";
import type { PendingApproval } from "@saas/agent-core";

// THE THREAD AGENT — one Durable Object (SQLite) per
// org:project:team:channel:thread_ts. The gateway hands it a turn with one
// RPC-style fetch; the turn is persisted to this object's FIFO and the call
// returns at once (the gateway then acks Slack). The object's alarm drains
// the FIFO one turn at a time — so two quick messages in a thread answer in
// order — with no 30 s background ceiling. It keeps the thread's memory, the
// config version the thread started on (pinned), and expires after 30 idle
// days.

export interface SlackTurn {
  orgId: string;
  projectId: string;
  env: "stage" | "prod";
  /** Which version this channel runs (AD-14); older turns carry only env. */
  runs?: "draft" | "published";
  apiAppId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  eventTs: string;
  slackUserId: string;
  text: string;
  botUserId?: string | null;
  botTokenSecretId: string;
}

const IDLE_TTL_MS = 30 * 24 * 3600 * 1000;
const KEEP_MESSAGES = 30;
const COMPACT_AT = 40;
const UPDATE_EVERY_MS = 1200;
const TURNS_PER_ALARM = 10;
/** How long an "ask first" call waits for its requester before it expires. */
export const APPROVAL_TTL_MS = 15 * 60 * 1000;
export const APPROVAL_ACTION_ID = "agentdesk_approval";

/** A run paused on "ask first" calls (AD-8): one per thread at a time. */
interface ParkedApproval {
  id: string;
  turn: SlackTurn;
  runId: string;
  pending: PendingApproval[];
  /** The model messages up to the pause: history + the run's response. */
  messages: ModelMessage[];
  placeholderTs: string | null;
  approvalTs: string | null;
  expiresAt: number;
  decision?: { approved: boolean; by: string } | undefined;
}

export class ThreadAgent extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, ts TEXT)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_ts TEXT UNIQUE, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    });
  }

  private meta(key: string): string | null {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, value);
  }

  /** POST /turn — enqueue and return; the alarm does the work. */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/turn") {
      const turn = (await request.json()) as SlackTurn;
      const inserted = this.sql
        .exec(`INSERT INTO turns (event_ts, payload, created_at) VALUES (?, ?, ?) ON CONFLICT (event_ts) DO NOTHING RETURNING seq`, turn.eventTs, JSON.stringify(turn), Date.now())
        .toArray();
      if (inserted.length === 0) return Response.json({ data: { queued: false, duplicate: true } }, { status: 200 });
      this.setMeta("last_active", String(Date.now()));
      await this.ctx.storage.setAlarm(Date.now());
      return Response.json({ data: { queued: true } }, { status: 202 });
    }
    if (request.method === "POST" && url.pathname === "/approval") {
      const body = (await request.json()) as { approvalId?: string; approved?: boolean; slackUserId?: string };
      const parked = this.parked();
      if (!parked || parked.id !== body.approvalId || parked.decision) {
        return Response.json({ error: { code: "not_found", message: "This approval is no longer waiting." } }, { status: 404 });
      }
      // Only the person who asked can let the agent act on their request.
      if (body.slackUserId !== parked.turn.slackUserId) {
        await this.tellOnly(parked, body.slackUserId).catch(() => undefined);
        return Response.json({ error: { code: "forbidden", message: "Only the requester can decide." } }, { status: 403 });
      }
      parked.decision = { approved: body.approved === true, by: body.slackUserId };
      this.setMeta("approval", JSON.stringify(parked));
      await this.ctx.storage.setAlarm(Date.now());
      return Response.json({ data: { recorded: true } }, { status: 202 });
    }
    if (request.method === "GET" && url.pathname === "/state") {
      const messages = this.sql.exec(`SELECT COUNT(*) AS n FROM messages`).one().n;
      const pending = this.sql.exec(`SELECT COUNT(*) AS n FROM turns WHERE status = 'pending'`).one().n;
      const parked = this.parked();
      return Response.json({
        data: {
          messages,
          pending,
          pinnedVersion: this.meta("pinned_version"),
          approval: parked ? { id: parked.id, tools: parked.pending.map((p) => p.toolName), expiresAt: parked.expiresAt, decided: Boolean(parked.decision) } : null,
        },
      });
    }
    return new Response("not found", { status: 404 });
  }

  override async alarm(): Promise<void> {
    // A paused run holds the thread: new turns wait until it is decided or expires.
    const parked = this.parked();
    if (parked) {
      if (!parked.decision && Date.now() < parked.expiresAt) {
        await this.ctx.storage.setAlarm(parked.expiresAt);
        return;
      }
      try {
        await this.resume(parked);
      } catch (e) {
        console.error("thread-agent: resume failed", (e as Error).message);
        this.sql.exec(`DELETE FROM meta WHERE key = 'approval'`);
      }
      const again = this.parked();
      if (again) {
        await this.ctx.storage.setAlarm(again.expiresAt);
        return;
      }
    }
    let processed = 0;
    while (processed < TURNS_PER_ALARM) {
      const next = this.sql.exec(`SELECT seq, payload FROM turns WHERE status = 'pending' ORDER BY seq LIMIT 1`).toArray()[0];
      if (!next) break;
      this.sql.exec(`UPDATE turns SET status = 'running' WHERE seq = ?`, next.seq);
      try {
        await this.process(JSON.parse(String(next.payload)) as SlackTurn);
        this.sql.exec(`UPDATE turns SET status = 'done' WHERE seq = ?`, next.seq);
      } catch (e) {
        console.error("thread-agent: turn failed", (e as Error).message);
        this.sql.exec(`UPDATE turns SET status = 'failed' WHERE seq = ?`, next.seq);
      }
      processed++;
      // The turn paused on an approval: the rest of the queue waits for it.
      const held = this.parked();
      if (held) {
        await this.ctx.storage.setAlarm(held.expiresAt);
        return;
      }
    }
    // Keep only recent turn records; the conversation lives in `messages`.
    this.sql.exec(`DELETE FROM turns WHERE status IN ('done', 'failed') AND seq NOT IN (SELECT seq FROM turns ORDER BY seq DESC LIMIT 50)`);
    const pending = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM turns WHERE status = 'pending'`).one().n);
    if (pending > 0) {
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }
    const lastActive = Number(this.meta("last_active") ?? Date.now());
    if (Date.now() - lastActive >= IDLE_TTL_MS) {
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ctx.storage.setAlarm(lastActive + IDLE_TTL_MS);
  }

  private async process(turn: SlackTurn): Promise<void> {
    const { repo } = repoFor(this.env);
    const ring = kekRingFromEnv(this.env as unknown as Record<string, unknown>);
    if (!ring) throw new Error("vault not configured");
    const token = await createVault(repo, ring).get(turn.orgId, turn.botTokenSecretId);
    if (!token) throw new Error("installation token missing");
    const slack = slackClient(token, this.env.SLACK_API_URL);

    // The config the thread is pinned to (first turn: the version its channel runs).
    const pinned = this.meta("pinned_version");
    const runs = turn.runs ?? (turn.env === "stage" ? "draft" : "published");
    const choice: ConfigChoice = pinned ? { kind: "version", id: pinned } : { kind: runs };
    const bot = await loadBot(repo, turn.orgId, turn.projectId, choice);
    if (!bot) {
      await slack.postMessage({ channel: turn.channelId, thread_ts: turn.threadTs, text: "This bot has no published configuration yet." });
      return;
    }
    if (!pinned) this.setMeta("pinned_version", bot.version.id);

    // Thread memory: cold start reads the thread once from Slack.
    const count = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM messages`).one().n);
    if (count === 0 && turn.threadTs !== turn.eventTs) {
      const replies = await slack.replies({ channel: turn.channelId, ts: turn.threadTs, limit: 50 });
      for (const m of replies.messages ?? []) {
        if (!m.text || m.ts === turn.eventTs) continue;
        const role = m.bot_id ? "assistant" : "user";
        this.sql.exec(`INSERT INTO messages (role, content, ts) VALUES (?, ?, ?)`, role, stripMention(m.text, turn.botUserId ?? undefined), m.ts ?? null);
      }
    }
    const userText = stripMention(turn.text, turn.botUserId ?? undefined);
    this.sql.exec(`INSERT INTO messages (role, content, ts) VALUES ('user', ?, ?)`, userText, turn.eventTs);

    const identity = this.identity(bot);
    const placeholder = await slack.postMessage({ channel: turn.channelId, thread_ts: turn.threadTs, text: "_is thinking…_", ...identity });
    const messages = this.history();
    const asked = this.asker(slack, bot, turn);
    const result = await runTurn(this.env, bot, {
      ...this.turnInput(turn),
      messages,
      onText: this.streamer(slack, turn.channelId, placeholder.ts ?? null),
      askChoice: asked.askChoice,
    });
    await this.settle(slack, bot, turn, result, messages, placeholder.ts ?? null, asked.questions);
  }

  /** Post the run's answer — or park it on its "ask first" calls. */
  private async settle(slack: SlackClient, bot: LoadedBot, turn: SlackTurn, result: TurnResult, messages: ModelMessage[], placeholderTs: string | null, asked: string[] = []): Promise<void> {
    const identity = this.identity(bot);
    // Connect-your-account links go only to the person who asked (AD-9).
    for (const link of result.authLinks) {
      await slack.postEphemeral({
        channel: turn.channelId,
        user: turn.slackUserId,
        thread_ts: turn.threadTs,
        text: `To let ${bot.displayName} use ${link.server} as you, connect your account: <${link.authorizeUrl}|Connect ${link.server}> (the link works once, for 10 minutes).`,
      });
    }
    if (result.status === "suspended" && result.pending.length) {
      const id = result.pending[0]!.approvalId;
      const expiresAt = Date.now() + APPROVAL_TTL_MS;
      const said = result.reply.trim();
      if (placeholderTs) await slack.update({ channel: turn.channelId, ts: placeholderTs, text: said ? toSlackMrkdwn(said) : "_waiting for approval…_" });
      const posted = await slack.postMessage({
        channel: turn.channelId,
        thread_ts: turn.threadTs,
        text: `${bot.displayName} wants to run ${result.pending.map((p) => p.toolName).join(", ")} — <@${turn.slackUserId}>, approve or deny.`,
        blocks: approvalBlocks({ thread: threadName(turn), id, bot: bot.displayName, requester: turn.slackUserId, pending: result.pending }),
        ...identity,
      });
      const parked: ParkedApproval = {
        id,
        turn,
        runId: result.runId,
        pending: result.pending,
        messages: [...messages, ...result.responseMessages],
        placeholderTs,
        approvalTs: posted.ts ?? null,
        expiresAt,
      };
      this.setMeta("approval", JSON.stringify(parked));
      return;
    }
    // A turn that asked with buttons may say nothing else: point at the question.
    const said = stripReplyFooter(result.reply).trim();
    const replyText = said || !asked.length ? result.reply : `_Waiting for an answer to the question below._${result.reply.trimEnd() ? `\n\n${result.reply.trim()}` : ""}`;
    if (placeholderTs) await slack.update({ channel: turn.channelId, ts: placeholderTs, text: replyText });
    else await slack.postMessage({ channel: turn.channelId, thread_ts: turn.threadTs, text: replyText, ...identity });
    if (result.status === "completed") {
      // The thread's memory keeps what was asked, so the click's turn has context.
      const remembered = [said, ...asked.map((q) => `[asked with buttons] ${q}`)].filter(Boolean).join("\n");
      this.sql.exec(`INSERT INTO messages (role, content, ts) VALUES ('assistant', ?, ?)`, remembered || result.reply, placeholderTs);
    }
    this.compact();
  }

  /** Continue a parked run with the person's answer (or its expiry). */
  private async resume(parked: ParkedApproval): Promise<void> {
    this.sql.exec(`DELETE FROM meta WHERE key = 'approval'`);
    const turn = parked.turn;
    const { repo } = repoFor(this.env);
    const ring = kekRingFromEnv(this.env as unknown as Record<string, unknown>);
    if (!ring) throw new Error("vault not configured");
    const token = await createVault(repo, ring).get(turn.orgId, turn.botTokenSecretId);
    if (!token) throw new Error("installation token missing");
    const slack = slackClient(token, this.env.SLACK_API_URL);
    const pinned = this.meta("pinned_version");
    const bot = pinned ? await loadBot(repo, turn.orgId, turn.projectId, { kind: "version", id: pinned }) : null;
    if (!bot) throw new Error("the thread's configuration is gone");

    const approved = parked.decision?.approved === true;
    const outcome = parked.decision
      ? approved
        ? `✅ Approved by <@${parked.decision.by}>`
        : `🚫 Denied by <@${parked.decision.by}>`
      : "⌛ Expired — nobody answered in 15 minutes";
    if (parked.approvalTs) {
      await slack.update({
        channel: turn.channelId,
        ts: parked.approvalTs,
        text: `${outcome}: ${parked.pending.map((p) => p.toolName).join(", ")}`,
        blocks: decidedBlocks(outcome, parked.pending),
      });
    }
    const reason = parked.decision ? (approved ? undefined : "The requester denied this action.") : "Nobody approved this action in time.";
    const messages: ModelMessage[] = [
      ...parked.messages,
      {
        role: "tool",
        content: parked.pending.map((p) => ({ type: "tool-approval-response" as const, approvalId: p.approvalId, approved, ...(reason ? { reason } : {}) })),
      } as ModelMessage,
    ];
    const placeholderTs = parked.placeholderTs;
    const asked = this.asker(slack, bot, turn);
    const result = await runTurn(this.env, bot, {
      ...this.turnInput(turn),
      messages,
      onText: this.streamer(slack, turn.channelId, placeholderTs),
      askChoice: asked.askChoice,
    });
    await this.settle(slack, bot, turn, result, parked.messages, placeholderTs, asked.questions);
  }

  private parked(): ParkedApproval | null {
    const raw = this.meta("approval");
    return raw ? (JSON.parse(raw) as ParkedApproval) : null;
  }

  /** Someone else pressed the button: tell only them. */
  private async tellOnly(parked: ParkedApproval, user: string | undefined): Promise<void> {
    if (!user) return;
    const { repo } = repoFor(this.env);
    const ring = kekRingFromEnv(this.env as unknown as Record<string, unknown>);
    const token = ring ? await createVault(repo, ring).get(parked.turn.orgId, parked.turn.botTokenSecretId) : null;
    if (!token) return;
    await slackClient(token, this.env.SLACK_API_URL).postEphemeral({
      channel: parked.turn.channelId,
      user,
      thread_ts: parked.turn.threadTs,
      text: `Only <@${parked.turn.slackUserId}> can approve this — they asked for it.`,
    });
  }

  /** The agent's name and icon: its own avatar, else its generated one (AD-48). */
  private identity(bot: LoadedBot): { username: string; icon_url?: string } {
    return botIdentity(bot, this.env.PUBLIC_API_ORIGIN);
  }

  /**
   * askChoice for this turn (AD-43): records the prompt (asked by this
   * thread), posts it with buttons in the thread as the agent, and notes the
   * question so the thread remembers it. The click comes back through
   * slack-gateway-worker as the thread's next turn.
   */
  private asker(slack: SlackClient, bot: LoadedBot, turn: SlackTurn): { askChoice: AskChoice; questions: string[] } {
    const questions: string[] = [];
    const askChoice: AskChoice = async (input) => {
      if (!this.env.PLATFORM_DB) throw new Error("prompts are not available");
      const prompts = createPromptsRepository(createSqlExecutor(this.env.PLATFORM_DB));
      const options = normalizeOptions(input.options);
      const only = normalizeOnly(input.only);
      const prompt = await prompts.createPrompt({
        orgId: turn.orgId,
        projectId: turn.projectId,
        teamId: turn.teamId,
        channelId: turn.channelId,
        threadTs: turn.threadTs,
        question: input.question,
        options,
        allowedUsers: only,
        askedBy: `turn:${threadName(turn)}`,
        runs: turn.runs ?? (turn.env === "stage" ? "draft" : "published"),
        expiresAt: promptExpiry(input.expiresInMinutes),
      });
      const posted = await slack.postMessage({
        channel: turn.channelId,
        thread_ts: turn.threadTs,
        text: `${input.question} (${options.map((o) => o.label).join(" / ")})`,
        blocks: promptBlocks({ id: prompt.id, question: input.question, options, allowedUsers: only }),
        ...this.identity(bot),
      });
      if (!posted.ok || !posted.ts) throw new Error(`Slack: ${posted.error ?? "the question was not posted"}`);
      await prompts.setPromptMessage(prompt.id, posted.ts, turn.threadTs);
      questions.push(`${input.question} — options: ${options.map((o) => o.label).join(", ")}`);
      return { promptId: prompt.id };
    };
    return { askChoice, questions };
  }

  private turnInput(turn: SlackTurn) {
    return {
      orgId: turn.orgId,
      projectId: turn.projectId,
      env: turn.env,
      source: "slack" as const,
      channelId: turn.channelId,
      teamId: turn.teamId,
      threadTs: turn.threadTs,
      slackUserId: turn.slackUserId,
      userName: `<@${turn.slackUserId}>`,
      pauseOnApproval: true,
    };
  }

  /** Stream partial text into the placeholder, at most every UPDATE_EVERY_MS. */
  private streamer(slack: SlackClient, channel: string, ts: string | null) {
    let lastUpdate = 0;
    let lastText = "";
    return async (text: string) => {
      if (!ts || Date.now() - lastUpdate < UPDATE_EVERY_MS || text === lastText) return;
      lastUpdate = Date.now();
      lastText = text;
      await slack.update({ channel, ts, text: `${toSlackMrkdwn(text)} …` });
    };
  }

  /** The model's view of the thread: the compacted summary, then recent messages. */
  private history(): ModelMessage[] {
    const rows = this.sql.exec(`SELECT role, content FROM messages ORDER BY seq DESC LIMIT ?`, KEEP_MESSAGES).toArray().reverse();
    const summary = this.meta("summary");
    const messages: ModelMessage[] = rows.map((r) => ({ role: r.role === "assistant" ? "assistant" : "user", content: String(r.content) }) as ModelMessage);
    if (summary) messages.unshift({ role: "user", content: `(Earlier in this thread, summarized)\n${summary}` });
    // The model expects the conversation to open with the user.
    while (messages.length && messages[0]!.role === "assistant") messages.shift();
    return messages;
  }

  /** Past COMPACT_AT messages, fold the oldest into a bounded digest. */
  private compact(): void {
    const total = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM messages`).one().n);
    if (total <= COMPACT_AT) return;
    const old = this.sql.exec(`SELECT seq, role, content FROM messages ORDER BY seq LIMIT ?`, total - KEEP_MESSAGES).toArray();
    const digest = old.map((r) => `- ${r.role}: ${String(r.content).replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
    const summary = `${this.meta("summary") ?? ""}\n${digest}`.trim().slice(-6000);
    this.setMeta("summary", summary);
    const lastSeq = old[old.length - 1]?.seq;
    if (lastSeq !== undefined) this.sql.exec(`DELETE FROM messages WHERE seq <= ?`, lastSeq);
  }
}

/** The object's name: tenant-prefixed, one per Slack thread. */
export function threadName(t: Pick<SlackTurn, "orgId" | "projectId" | "teamId" | "channelId" | "threadTs">): string {
  return `${t.orgId}:${t.projectId}:${t.teamId}:${t.channelId}:${t.threadTs}`;
}

/** The Approve / Deny message: what the agent wants to run, with what. */
export function approvalBlocks(a: { thread: string; id: string; bot: string; requester: string; pending: PendingApproval[] }): unknown[] {
  const calls = a.pending
    .map((p) => {
      const args = JSON.stringify(p.input ?? {}, null, 1);
      return `*${p.toolName}*${p.reason ? ` — ${p.reason}` : ""}\n\`\`\`${args.length > 600 ? `${args.slice(0, 600)}…` : args}\`\`\``;
    })
    .join("\n");
  const value = (approved: boolean) => JSON.stringify({ t: a.thread, a: a.id, ok: approved });
  return [
    { type: "section", text: { type: "mrkdwn", text: `:raised_hand: *${a.bot}* wants to act and needs your OK.\n${calls}` } },
    { type: "context", elements: [{ type: "mrkdwn", text: `Only <@${a.requester}> can decide · expires in 15 minutes` }] },
    {
      type: "actions",
      block_id: "agentdesk_approval",
      elements: [
        { type: "button", action_id: APPROVAL_ACTION_ID, style: "primary", text: { type: "plain_text", text: "Approve" }, value: value(true) },
        { type: "button", action_id: `${APPROVAL_ACTION_ID}_deny`, style: "danger", text: { type: "plain_text", text: "Deny" }, value: value(false) },
      ],
    },
  ];
}

function decidedBlocks(outcome: string, pending: PendingApproval[]): unknown[] {
  return [{ type: "context", elements: [{ type: "mrkdwn", text: `${outcome} · ${pending.map((p) => `\`${p.toolName}\``).join(", ")}` }] }];
}
