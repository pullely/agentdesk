import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// Questions with buttons (AD-42, design §7c). A prompt is created before it is
// posted (its id goes in the buttons), answered once by a click, and its answer
// belongs to whoever asked: "turn:<thread>" or "mcp:<client id>".

export interface PromptOption {
  label: string;
  value: string;
  style?: "primary" | "danger";
}

export interface AgentPrompt {
  id: string;
  orgId: string;
  projectId: string;
  teamId: string;
  channelId: string;
  threadTs: string | null;
  messageTs: string | null;
  question: string;
  options: PromptOption[];
  allowedUsers: string[];
  askedBy: string;
  runs: "draft" | "published";
  status: "open" | "answered" | "cancelled";
  answerIndex: number | null;
  answerLabel: string | null;
  answerValue: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
  expiresAt: string;
  createdAt: string;
}

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const json = <T>(v: unknown, d: T): T => {
  try {
    return v ? (JSON.parse(String(v)) as T) : d;
  } catch {
    return d;
  }
};

function mapPrompt(r: SqlRow): AgentPrompt {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    projectId: String(r.project_id),
    teamId: String(r.team_id),
    channelId: String(r.channel_id),
    threadTs: s(r.thread_ts),
    messageTs: s(r.message_ts),
    question: String(r.question),
    options: json<PromptOption[]>(r.options_json, []),
    allowedUsers: json<string[]>(r.allowed_users_json, []),
    askedBy: String(r.asked_by),
    runs: r.runs === "draft" ? "draft" : "published",
    status: r.status as AgentPrompt["status"],
    answerIndex: r.answer_index === null || r.answer_index === undefined ? null : Number(r.answer_index),
    answerLabel: s(r.answer_label),
    answerValue: s(r.answer_value),
    answeredBy: s(r.answered_by),
    answeredAt: s(r.answered_at),
    expiresAt: String(r.expires_at),
    createdAt: String(r.created_at),
  };
}

export function createPromptsRepository(db: SqlExecutor) {
  return {
    async createPrompt(p: { orgId: string; projectId: string; teamId: string; channelId: string; threadTs: string | null; question: string; options: PromptOption[]; allowedUsers: string[]; askedBy: string; runs?: "draft" | "published"; expiresAt: string }): Promise<AgentPrompt> {
      const id = crypto.randomUUID();
      const { rows } = await db.execute(
        `INSERT INTO agent_prompts (id, org_id, project_id, team_id, channel_id, thread_ts, question, options_json, allowed_users_json, asked_by, runs, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [id, p.orgId, p.projectId, p.teamId, p.channelId, p.threadTs, p.question, JSON.stringify(p.options), JSON.stringify(p.allowedUsers), p.askedBy, p.runs ?? "published", p.expiresAt],
      );
      return mapPrompt(rows[0]!);
    },
    /** Once posted: where the message is (and its thread, when it started one). */
    async setPromptMessage(id: string, messageTs: string, threadTs: string): Promise<void> {
      await db.execute(`UPDATE agent_prompts SET message_ts = $2, thread_ts = COALESCE(thread_ts, $3) WHERE id = $1`, [id, messageTs, threadTs]);
    },
    async getPrompt(id: string): Promise<AgentPrompt | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_prompts WHERE id = $1`, [id]);
      return rows[0] ? mapPrompt(rows[0]) : null;
    },
    /**
     * The click: open → answered, in one statement, only while it is open and
     * unexpired. Null when it was already answered, cancelled or expired.
     */
    async answerPrompt(id: string, a: { index: number; label: string; value: string; by: string }): Promise<AgentPrompt | null> {
      const t = new Date().toISOString();
      const { rows } = await db.execute(
        `UPDATE agent_prompts SET status = 'answered', answer_index = $2, answer_label = $3, answer_value = $4, answered_by = $5, answered_at = $6
         WHERE id = $1 AND status = 'open' AND expires_at > $6 RETURNING *`,
        [id, a.index, a.label, a.value, a.by, t],
      );
      return rows[0] ? mapPrompt(rows[0]) : null;
    },
    /** Close an open prompt its asker made. */
    async cancelPrompt(orgId: string, id: string, askedBy: string): Promise<AgentPrompt | null> {
      const { rows } = await db.execute(`UPDATE agent_prompts SET status = 'cancelled' WHERE org_id = $1 AND id = $2 AND asked_by = $3 AND status = 'open' RETURNING *`, [orgId, id, askedBy]);
      return rows[0] ? mapPrompt(rows[0]) : null;
    },
    /** Answers to one asker's prompts since a time, newest first. */
    async listAnswers(orgId: string, askedBy: string, since: string, limit = 50): Promise<AgentPrompt[]> {
      const { rows } = await db.execute(
        `SELECT * FROM agent_prompts WHERE org_id = $1 AND asked_by = $2 AND status = 'answered' AND answered_at >= $3 ORDER BY answered_at DESC LIMIT $4`,
        [orgId, askedBy, since, Math.min(Math.max(limit, 1), 200)],
      );
      return rows.map(mapPrompt);
    },
  };
}

export type PromptsRepository = ReturnType<typeof createPromptsRepository>;
