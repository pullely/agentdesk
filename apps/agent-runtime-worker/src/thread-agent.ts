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
import { AGENT_RUN_MAX_STEPS } from "@saas/agent-core/jobs";
import { toPublicId } from "@saas/worker-kit";
import { agentStoreCall } from "./datastore.js";
import { reportRun, type JobTurn } from "./job-run.js";

// THE THREAD AGENT — one Durable Object (SQLite) per
// org:project:team:channel:thread_ts. The gateway hands it a turn with one
// RPC-style fetch; the turn is persisted to this object's FIFO and the call
// returns at once (the gateway then acks Slack). The object's alarm drains
// the FIFO one turn at a time — so two quick messages in a thread answer in
// order — with no 30 s background ceiling. It keeps the thread's memory, the
// config version the thread started on (pinned), and expires after 30 idle
// days.
//
// A job's agent run (agentdesk-agent-jobs JB-11, design §7) is a turn here
// too (POST /job): in its channel thread's object, so a person's reply is the
// thread's next turn, or in an object of its own when it is silent. It runs
// the published config with the unattended line, its step cap and its time
// limit; an ask-first call parks it with a card anyone in the channel may
// decide (the management channel for a silent run), and an expired card is a
// deny. Its final text may be written to a store item; its end is reported to
// jobs-worker.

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

/**
 * The longest one stretch of a job run works: an alarm may run 15 minutes,
 * so a job's max_minutes above this is cut here (an approval's wait does
 * not count).
 */
export const JOB_SEGMENT_MAX_MS = 14 * 60 * 1000;

/** A parked job run: what it needs to go on. */
interface ParkedJob {
  turn: JobTurn;
  /** Work time left (ms) for the job's max_minutes. */
  budgetMs: number;
  /** An approval was denied or expired: the run ends `denied`. */
  denied: boolean;
}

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
  /** A job's run (JB-11): anyone may decide, and it goes on as the job's. */
  job?: ParkedJob;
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
    if (request.method === "POST" && url.pathname === "/job") {
      const job = (await request.json()) as JobTurn;
      const inserted = this.sql
        .exec(`INSERT INTO turns (event_ts, payload, created_at) VALUES (?, ?, ?) ON CONFLICT (event_ts) DO NOTHING RETURNING seq`, `job:${job.run.fire.id}`, JSON.stringify(job), Date.now())
        .toArray();
      if (inserted.length === 0) return Response.json({ data: { queued: false, duplicate: true } }, { status: 200 });
      this.setMeta("last_active", String(Date.now()));
      // A job's thread always runs the config published at fire time.
      this.sql.exec(`DELETE FROM meta WHERE key = 'pinned_version'`);
      await this.ctx.storage.setAlarm(Date.now());
      return Response.json({ data: { queued: true } }, { status: 202 });
    }
    if (request.method === "POST" && url.pathname === "/approval") {
      const body = (await request.json()) as { approvalId?: string; approved?: boolean; slackUserId?: string };
      const parked = this.parked();
      if (!parked || parked.id !== body.approvalId || parked.decision) {
        return Response.json({ error: { code: "not_found", message: "This approval is no longer waiting." } }, { status: 404 });
      }
      // Only the person who asked can let the agent act on their request;
      // a job's run asked nobody, so anyone where the card is may decide.
      if (!parked.job && body.slackUserId !== parked.turn.slackUserId) {
        await this.tellOnly(parked, body.slackUserId).catch(() => undefined);
        return Response.json({ error: { code: "forbidden", message: "Only the requester can decide." } }, { status: 403 });
      }
      if (!body.slackUserId) return Response.json({ error: { code: "invalid", message: "Who decided is required." } }, { status: 400 });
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
        if (parked.job) await this.resumeJob(parked, parked.job);
        else await this.resume(parked);
      } catch (e) {
        console.error("thread-agent: resume failed", (e as Error).message);
        this.sql.exec(`DELETE FROM meta WHERE key = 'approval'`);
        if (parked.job) await reportRun(this.env, parked.job.turn.run, { state: "ended", outcome: "failed", error: "the run could not go on after its approval" });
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
      const payload = JSON.parse(String(next.payload)) as SlackTurn | JobTurn;
      try {
        if ("kind" in payload && payload.kind === "job") await this.processJob(payload);
        else await this.process(payload as SlackTurn);
        this.sql.exec(`UPDATE turns SET status = 'done' WHERE seq = ?`, next.seq);
      } catch (e) {
        console.error("thread-agent: turn failed", (e as Error).message);
        this.sql.exec(`UPDATE turns SET status = 'failed' WHERE seq = ?`, next.seq);
        if ("kind" in payload && payload.kind === "job") {
          await reportRun(this.env, payload.run, { state: "ended", outcome: "failed", error: (e as Error).message?.slice(0, 300) || "the run failed" });
        }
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
        blocks: approvalBlocks({ thread: threadName(turn), id, bot: bot.displayName, requester: turn.slackUserId, pending: result.pending, minutes: APPROVAL_TTL_MS / 60000 }),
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
      : `⌛ Expired — nobody answered in ${Math.round(APPROVAL_TTL_MS / 60000)} minutes`;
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

  // ── job runs (JB-11) ─────────────────────────────────────

  private async jobSlack(job: JobTurn): Promise<SlackClient | null> {
    if (!job.botTokenSecretId) return null;
    const { repo } = repoFor(this.env);
    const ring = kekRingFromEnv(this.env as unknown as Record<string, unknown>);
    const token = ring ? await createVault(repo, ring).get(job.run.orgId, job.botTokenSecretId) : null;
    return token ? slackClient(token, this.env.SLACK_API_URL) : null;
  }

  /** A job's run: the published config, the rendered prompt as the user turn. */
  private async processJob(job: JobTurn): Promise<void> {
    const run = job.run;
    const { repo } = repoFor(this.env);
    const bot = await loadBot(repo, run.orgId, run.projectId, { kind: "published" });
    if (!bot) {
      await reportRun(this.env, run, { state: "ended", outcome: "failed", error: "the agent has no published configuration" });
      return;
    }
    const slack = await this.jobSlack(job);
    let messages: ModelMessage[];
    let placeholderTs: string | null = null;
    if (!job.silent) {
      // The thread remembers the job's prompt, so a reply has its context.
      this.setMeta("pinned_version", bot.version.id);
      this.sql.exec(`INSERT INTO messages (role, content, ts) VALUES ('user', ?, ?)`, run.prompt, `job:${run.fire.id}`);
      messages = this.history();
      if (slack && job.channelId && job.threadTs) {
        const placeholder = await slack.postMessage({ channel: job.channelId, thread_ts: job.threadTs, text: "_is working on it…_", ...this.identity(bot) });
        placeholderTs = placeholder.ts ?? null;
      }
    } else {
      messages = [{ role: "user", content: run.prompt }];
    }
    await this.runJob(job, bot, slack, messages, placeholderTs, { turn: job, budgetMs: Math.min(run.maxMinutes * 60_000, JOB_SEGMENT_MAX_MS), denied: false });
  }

  /** One stretch of a job's run: until it ends, times out, or parks on an approval. */
  private async runJob(job: JobTurn, bot: LoadedBot, slack: SlackClient | null, messages: ModelMessage[], placeholderTs: string | null, state: ParkedJob): Promise<void> {
    const run = job.run;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.max(state.budgetMs, 0));
    const t0 = Date.now();
    let result: TurnResult;
    try {
      result = await runTurn(this.env, bot, {
        orgId: run.orgId,
        projectId: run.projectId,
        env: this.env.ENVIRONMENT === "prod" ? "prod" : "stage",
        source: "job",
        job: { id: run.job.id, name: run.job.name, fireId: run.fire.id, reason: run.fire.reason, channel: job.silent ? null : job.channelId },
        ...(!job.silent && job.channelId ? { channelId: job.channelId, teamId: job.teamId ?? undefined, threadTs: job.threadTs ?? undefined } : {}),
        messages,
        maxSteps: Math.min(run.maxSteps ?? bot.version.params.maxSteps ?? 8, AGENT_RUN_MAX_STEPS),
        abortSignal: abort.signal,
        pauseOnApproval: true,
        onStart: (runId) => reportRun(this.env, run, { state: "started", runId }),
        ...(slack && placeholderTs && job.channelId ? { onText: this.streamer(slack, job.channelId, placeholderTs) } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
    state.budgetMs -= Date.now() - t0;

    if (result.status === "suspended" && result.pending.length) {
      const id = result.pending[0]!.approvalId;
      const minutes = run.approvalTimeoutMinutes;
      let approvalTs: string | null = null;
      // The card goes to the run's thread, or the management channel; with neither, nobody can approve.
      if (slack && job.channelId) {
        const posted = await slack.postMessage({
          channel: job.channelId,
          ...(job.threadTs ? { thread_ts: job.threadTs } : {}),
          text: `${bot.displayName} wants to run ${result.pending.map((p) => p.toolName).join(", ")} for the job ${run.job.name} — approve or deny.`,
          blocks: approvalBlocks({ thread: this.ownName(job), id, bot: bot.displayName, requester: null, pending: result.pending, minutes, job: run.job.name }),
          ...this.identity(bot),
        });
        approvalTs = posted.ok ? (posted.ts ?? null) : null;
      }
      if (placeholderTs && slack && job.channelId) {
        const said = result.reply.trim();
        await slack.update({ channel: job.channelId, ts: placeholderTs, text: said ? toSlackMrkdwn(said) : "_waiting for approval…_" });
      }
      const expiresAt = approvalTs ? Date.now() + minutes * 60_000 : Date.now();
      const synthetic: SlackTurn = {
        orgId: run.orgId,
        projectId: run.projectId,
        env: this.env.ENVIRONMENT === "prod" ? "prod" : "stage",
        apiAppId: "",
        teamId: job.teamId ?? "",
        channelId: job.channelId ?? "",
        threadTs: job.threadTs ?? "",
        eventTs: `job:${run.fire.id}`,
        slackUserId: "",
        text: run.prompt,
        botTokenSecretId: job.botTokenSecretId ?? "",
      };
      const parked: ParkedApproval = {
        id,
        turn: synthetic,
        runId: result.runId,
        pending: result.pending,
        messages: [...messages, ...result.responseMessages],
        placeholderTs,
        approvalTs,
        expiresAt,
        job: state,
      };
      this.setMeta("approval", JSON.stringify(parked));
      await reportRun(this.env, run, { state: "waiting", runId: result.runId, until: expiresAt });
      return;
    }

    // The end: the answer in the thread, the output item, the report.
    if (!job.silent && slack && job.channelId && job.threadTs) {
      if (placeholderTs) await slack.update({ channel: job.channelId, ts: placeholderTs, text: result.reply });
      else await slack.postMessage({ channel: job.channelId, thread_ts: job.threadTs, text: result.reply, ...this.identity(bot) });
    }
    if (!job.silent && result.status === "completed") {
      this.sql.exec(`INSERT INTO messages (role, content, ts) VALUES ('assistant', ?, ?)`, stripReplyFooter(result.reply).trim() || result.reply, placeholderTs);
      this.compact();
    }
    let outcome: "succeeded" | "failed" | "timed_out" | "denied" =
      result.status === "completed" ? (state.denied ? "denied" : "succeeded") : result.status === "timed_out" ? "timed_out" : "failed";
    let error = result.error ?? (state.denied ? "an approval was denied or expired; the run went on without it" : null);
    if (result.status === "completed" && run.output) {
      const written = await this.writeOutput(job, result).catch((e: Error) => e.message || "error");
      if (written !== true) {
        outcome = "failed";
        error = `the output was not written to ${run.output.store}/${run.output.key}: ${written}`;
      }
    }
    await reportRun(this.env, run, { state: "ended", runId: result.runId, outcome, error });
  }

  /** Go on after a job run's approval was decided or expired (an expiry is a deny). */
  private async resumeJob(parked: ParkedApproval, state: ParkedJob): Promise<void> {
    this.sql.exec(`DELETE FROM meta WHERE key = 'approval'`);
    const job = state.turn;
    const run = job.run;
    const { repo } = repoFor(this.env);
    const bot = await loadBot(repo, run.orgId, run.projectId, { kind: "published" });
    if (!bot) {
      await reportRun(this.env, run, { state: "ended", outcome: "failed", error: "the agent has no published configuration" });
      return;
    }
    const slack = await this.jobSlack(job);
    const approved = parked.decision?.approved === true;
    const minutes = run.approvalTimeoutMinutes;
    const outcome = parked.decision
      ? approved
        ? `✅ Approved by <@${parked.decision.by}>`
        : `🚫 Denied by <@${parked.decision.by}>`
      : parked.approvalTs
        ? `⌛ Expired — nobody answered in ${formatMinutes(minutes)}, so it is denied`
        : "🚫 Denied — there was nowhere to ask";
    if (slack && parked.approvalTs && job.channelId) {
      await slack.update({ channel: job.channelId, ts: parked.approvalTs, text: `${outcome}: ${parked.pending.map((p) => p.toolName).join(", ")}`, blocks: decidedBlocks(outcome, parked.pending) });
    }
    if (!approved) state.denied = true;
    const reason = approved
      ? undefined
      : parked.decision
        ? "A person denied this action."
        : parked.approvalTs
          ? "Nobody approved this action in time."
          : "Nobody could be asked to approve this action (no thread and no management channel).";
    const messages: ModelMessage[] = [
      ...parked.messages,
      {
        role: "tool",
        content: parked.pending.map((p) => ({ type: "tool-approval-response" as const, approvalId: p.approvalId, approved, ...(reason ? { reason } : {}) })),
      } as ModelMessage,
    ];
    await this.runJob(job, bot, slack, messages, parked.placeholderTs, state);
  }

  /**
   * The run's final text to its output item (design §7): {text, fire, run,
   * at}, written as the run (so it is the job's own write). An item that
   * already holds this fire's output is left as it is.
   */
  private async writeOutput(job: JobTurn, result: TurnResult): Promise<true> {
    const out = job.run.output!;
    if (!this.env.PLATFORM_DB) throw new Error("the database is not bound");
    const db = createSqlExecutor(this.env.PLATFORM_DB);
    const call = agentStoreCall(this.env, db, job.run.orgId, job.run.projectId);
    const fire = toPublicId("jf", job.run.fire.id);
    const current = (await call({ op: "get", store: out.store, key: out.key }).catch(() => null)) as { value?: { fire?: unknown } } | null;
    if (current?.value && typeof current.value === "object" && current.value.fire === fire) return true;
    await call({
      op: "put",
      store: out.store,
      key: out.key,
      value: { text: stripReplyFooter(result.reply).trim(), fire, run: toPublicId("run", result.runId), at: new Date().toISOString() },
      by: `run:${result.runId}`,
    });
    return true;
  }

  /** This object's own name, as the approval card's click names it. */
  private ownName(job: JobTurn): string {
    return job.silent
      ? `${job.run.orgId}:${job.run.projectId}:${job.teamId ?? "-"}:job:${job.run.fire.id}`
      : threadName({ orgId: job.run.orgId, projectId: job.run.projectId, teamId: job.teamId ?? "", channelId: job.channelId ?? "", threadTs: job.threadTs ?? "" });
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
export function approvalBlocks(a: { thread: string; id: string; bot: string; requester: string | null; pending: PendingApproval[]; minutes: number; job?: string }): unknown[] {
  const calls = a.pending
    .map((p) => {
      const args = JSON.stringify(p.input ?? {}, null, 1);
      return `*${p.toolName}*${p.reason ? ` — ${p.reason}` : ""}\n\`\`\`${args.length > 600 ? `${args.slice(0, 600)}…` : args}\`\`\``;
    })
    .join("\n");
  const value = (approved: boolean) => JSON.stringify({ t: a.thread, a: a.id, ok: approved });
  return [
    { type: "section", text: { type: "mrkdwn", text: `:raised_hand: *${a.bot}* wants to act and needs your OK${a.job ? ` (job *${a.job}*, unattended)` : ""}.\n${calls}` } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `${a.requester ? `Only <@${a.requester}> can decide` : "Anyone here can decide"} · expires in ${formatMinutes(a.minutes)}${a.requester ? "" : " (then it is denied)"}` }],
    },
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

function formatMinutes(m: number): string {
  if (m % 60 === 0 && m >= 60) return m === 60 ? "1 hour" : `${m / 60} hours`;
  return m === 1 ? "1 minute" : `${Math.round(m)} minutes`;
}

function decidedBlocks(outcome: string, pending: PendingApproval[]): unknown[] {
  return [{ type: "context", elements: [{ type: "mrkdwn", text: `${outcome} · ${pending.map((p) => `\`${p.toolName}\``).join(", ")}` }] }];
}
