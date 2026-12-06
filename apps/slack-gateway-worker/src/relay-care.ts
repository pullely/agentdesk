import { createAgentsRepository, createRelaysRepository, type Relay } from "@saas/db/agents";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/d1";
import type { Env } from "./env.js";
import { botToken, slackCall } from "./management.js";

// agentdesk-slack-relay SR-7 — control words in a relay thread, one reminder
// per question left open, and a relay question's expiry (design §8).

export const CONTROL_WORDS = ["stop", "pause", "resume", "status"] as const;
export type ControlWord = (typeof CONTROL_WORDS)[number];
export const REMIND_AFTER_MS = 30 * 60_000;

/** "stop", "@agent stop", "Pause." → the word; anything else → null. */
export function controlWord(text: string | undefined): ControlWord | null {
  const t = (text ?? "")
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "");
  return (CONTROL_WORDS as readonly string[]).includes(t) ? (t as ControlWord) : null;
}

const RELAY_PROMPTS = `asked_by = $1 AND status = 'open'`;

/** Apply a control word to a relay; returns what the person is told. */
export async function applyControl(db: SqlExecutor, relay: Relay, word: ControlWord): Promise<string> {
  const relays = createRelaysRepository(db);
  if (word === "stop") {
    await relays.setStatus(relay.id, "stopped");
    await db.execute(`UPDATE agent_prompts SET status = 'cancelled' WHERE ${RELAY_PROMPTS}`, [`relay:${relay.id}`]);
    return "Stopped. The session is told at its next check, and this thread takes no more answers.";
  }
  if (word === "pause") {
    await relays.setStatus(relay.id, "paused");
    return "Paused. The session is told at its next check; type resume to carry on.";
  }
  if (word === "resume") {
    await relays.setStatus(relay.id, "open");
    return "Resumed. The session is told at its next check.";
  }
  return `This relay is ${relay.status}${relay.statusLine ? `: ${relay.statusLine}` : ""}.`;
}

/** The person who connected the MCP client, as their linked Slack user in this workspace. */
async function connectorSlackUser(db: SqlExecutor, orgId: string, teamId: string, clientId: string): Promise<string | null> {
  const c = await db.execute(`SELECT granted_by FROM agent_mcp_clients WHERE org_id = $1 AND id = $2`, [orgId, clientId]);
  const uuid = c.rows[0]?.granted_by ? String(c.rows[0].granted_by) : null;
  if (!uuid) return null;
  const person = `usr_${uuid.replace(/-/g, "")}`;
  const l = await db.execute(`SELECT slack_user_id FROM slack_person_links WHERE org_id = $1 AND team_id = $2 AND person_id = $3`, [orgId, teamId, person]);
  return l.rows[0] ? String(l.rows[0].slack_user_id) : null;
}

async function sharedToken(env: Env, db: SqlExecutor, orgId: string, teamId: string): Promise<string | null> {
  const inst = (await createAgentsRepository(db).listInstallations(orgId)).find((i) => i.teamId === teamId && i.mode === "shared" && i.status === "active");
  return inst ? botToken(env, db, inst) : null;
}

/** The cron (every five minutes): reminders, then expiries. */
export async function runRelayCare(env: Env, nowMs = Date.now()): Promise<{ reminded: number; expired: number }> {
  if (!env.PLATFORM_DB) return { reminded: 0, expired: 0 };
  const db = createSqlExecutor(env.PLATFORM_DB);
  const now = new Date(nowMs).toISOString();
  let reminded = 0;
  let expired = 0;

  // One reminder per question an MCP session (or relay) asked and nobody answered.
  const due = await db.execute(
    `SELECT * FROM agent_prompts WHERE status = 'open' AND reminded_at IS NULL AND expires_at > $1 AND created_at <= $2
       AND (asked_by LIKE 'relay:%' OR asked_by LIKE 'mcp:%') ORDER BY created_at LIMIT 50`,
    [now, new Date(nowMs - REMIND_AFTER_MS).toISOString()],
  );
  for (const p of due.rows) {
    const claim = await db.execute(`UPDATE agent_prompts SET reminded_at = $2 WHERE id = $1 AND reminded_at IS NULL RETURNING id`, [p.id, now]);
    if (!claim.rows.length) continue;
    const orgId = String(p.org_id);
    const teamId = String(p.team_id);
    const askedBy = String(p.asked_by);
    let only: string[] = [];
    try {
      only = JSON.parse(String(p.allowed_users_json ?? "[]")) as string[];
    } catch {
      only = [];
    }
    let to = only;
    if (!to.length) {
      const clientId = askedBy.startsWith("mcp:") ? askedBy.slice(4) : ((await createRelaysRepository(db).getRelayById(askedBy.slice(6)))?.clientId ?? null);
      const u = clientId ? await connectorSlackUser(db, orgId, teamId, clientId) : null;
      to = u ? [u] : [];
    }
    if (!to.length) continue;
    const token = await sharedToken(env, db, orgId, teamId);
    if (!token) continue;
    const link = p.message_ts ? await slackCall(env, token, "chat.getPermalink", { channel: String(p.channel_id), message_ts: String(p.message_ts) }) : null;
    const where = link?.ok && link.permalink ? String(link.permalink) : `<#${String(p.channel_id)}>`;
    for (const user of to.slice(0, 5)) {
      const dm = await slackCall(env, token, "conversations.open", { users: user });
      const channel = (dm.channel as { id?: string } | undefined)?.id;
      if (!dm.ok || !channel) continue;
      await slackCall(env, token, "chat.postMessage", { channel, text: `A question is waiting for your answer: “${String(p.question).slice(0, 300)}” ${where}` });
    }
    reminded++;
  }

  // A relay question that expired unanswered: the relay is told once, and the buttons go.
  const gone = await db.execute(`SELECT * FROM agent_prompts WHERE status = 'open' AND expires_at <= $1 AND expiry_noted_at IS NULL AND asked_by LIKE 'relay:%' LIMIT 50`, [now]);
  for (const p of gone.rows) {
    const claim = await db.execute(`UPDATE agent_prompts SET expiry_noted_at = $2, status = 'cancelled' WHERE id = $1 AND expiry_noted_at IS NULL RETURNING id`, [p.id, now]);
    if (!claim.rows.length) continue;
    await createRelaysRepository(db).addEvent({ relayId: String(p.asked_by).slice(6), kind: "expired", text: String(p.question), promptId: String(p.id), ts: `expired:${String(p.id)}` });
    const token = await sharedToken(env, db, String(p.org_id), String(p.team_id));
    if (token && p.message_ts) {
      await slackCall(env, token, "chat.update", {
        channel: String(p.channel_id),
        ts: String(p.message_ts),
        text: `${String(p.question)} (no answer)`,
        blocks: [{ type: "section", text: { type: "mrkdwn", text: String(p.question) } }, { type: "context", elements: [{ type: "mrkdwn", text: "_No answer before it expired._" }] }],
      });
    }
    expired++;
  }
  return { reminded, expired };
}

/** Tell the person who typed a control word, privately. */
export async function tellPrivately(env: Env, db: SqlExecutor, orgId: string, teamId: string, channel: string, user: string, threadTs: string, text: string): Promise<void> {
  const token = await sharedToken(env, db, orgId, teamId);
  if (token) await slackCall(env, token, "chat.postEphemeral", { channel, user, thread_ts: threadTs, text });
}

