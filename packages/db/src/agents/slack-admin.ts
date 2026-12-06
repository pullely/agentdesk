import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// agentdesk-slack-relay SR-2 — Slack accounts linked to agentdesk people,
// the one-time tickets that make a link from Slack, and each org's private
// management channel (design §2–3).

export interface SlackPersonLink {
  orgId: string;
  teamId: string;
  slackUserId: string;
  /** The agentdesk subject id (usr_…). */
  personId: string;
  linkedAt: string;
}

export interface ManagementChannel {
  orgId: string;
  teamId: string;
  channelId: string;
  name: string | null;
  createdByApp: boolean;
  updatedAt: string;
}

export interface SlackLinkTicket {
  orgId: string;
  teamId: string;
  slackUserId: string;
  expiresAt: string;
  usedAt: string | null;
}

export const LINK_TICKET_MINUTES = 15;

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));

const mapLink = (r: SqlRow): SlackPersonLink => ({
  orgId: String(r.org_id),
  teamId: String(r.team_id),
  slackUserId: String(r.slack_user_id),
  personId: String(r.person_id),
  linkedAt: String(r.linked_at),
});

const mapChannel = (r: SqlRow): ManagementChannel => ({
  orgId: String(r.org_id),
  teamId: String(r.team_id),
  channelId: String(r.channel_id),
  name: s(r.name),
  createdByApp: Number(r.created_by_app) === 1,
  updatedAt: String(r.updated_at),
});

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function createSlackAdminRepository(db: SqlExecutor) {
  return {
    /**
     * Link a Slack user to a person. A Slack user is linked to one person;
     * a person has one Slack user per workspace. Re-linking replaces both.
     */
    async linkPerson(l: { orgId: string; teamId: string; slackUserId: string; personId: string }): Promise<SlackPersonLink> {
      await db.execute(`DELETE FROM slack_person_links WHERE (team_id = $1 AND slack_user_id = $2) OR (org_id = $3 AND team_id = $1 AND person_id = $4)`, [l.teamId, l.slackUserId, l.orgId, l.personId]);
      const { rows } = await db.execute(
        `INSERT INTO slack_person_links (org_id, team_id, slack_user_id, person_id) VALUES ($1, $2, $3, $4) RETURNING *`,
        [l.orgId, l.teamId, l.slackUserId, l.personId],
      );
      return mapLink(rows[0]!);
    },
    async linkOf(teamId: string, slackUserId: string): Promise<SlackPersonLink | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_person_links WHERE team_id = $1 AND slack_user_id = $2`, [teamId, slackUserId]);
      return rows[0] ? mapLink(rows[0]) : null;
    },
    async listLinks(orgId: string): Promise<SlackPersonLink[]> {
      const { rows } = await db.execute(`SELECT * FROM slack_person_links WHERE org_id = $1 ORDER BY linked_at`, [orgId]);
      return rows.map(mapLink);
    },
    async unlink(orgId: string, teamId: string, slackUserId: string): Promise<boolean> {
      const { rows } = await db.execute(`DELETE FROM slack_person_links WHERE org_id = $1 AND team_id = $2 AND slack_user_id = $3 RETURNING team_id`, [orgId, teamId, slackUserId]);
      return rows.length > 0;
    },

    /** A one-time ticket for a Slack user to link themselves; returns the raw token. */
    async createTicket(t: { orgId: string; teamId: string; slackUserId: string }, nowMs = Date.now()): Promise<string> {
      const bytes = crypto.getRandomValues(new Uint8Array(24));
      const token = `slk_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      await db.execute(`DELETE FROM slack_link_tickets WHERE expires_at < $1`, [new Date(nowMs).toISOString()]);
      await db.execute(`INSERT INTO slack_link_tickets (token_hash, org_id, team_id, slack_user_id, expires_at) VALUES ($1, $2, $3, $4, $5)`, [
        await sha256Hex(token),
        t.orgId,
        t.teamId,
        t.slackUserId,
        new Date(nowMs + LINK_TICKET_MINUTES * 60_000).toISOString(),
      ]);
      return token;
    },
    /** What a ticket is for, without using it (null when unknown, used or expired). */
    async peekTicket(token: string, nowMs = Date.now()): Promise<SlackLinkTicket | null> {
      const { rows } = await db.execute(`SELECT * FROM slack_link_tickets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2`, [await sha256Hex(token), new Date(nowMs).toISOString()]);
      const r = rows[0];
      return r ? { orgId: String(r.org_id), teamId: String(r.team_id), slackUserId: String(r.slack_user_id), expiresAt: String(r.expires_at), usedAt: null } : null;
    },
    /** Use a ticket: once, unexpired. */
    async takeTicket(token: string, nowMs = Date.now()): Promise<SlackLinkTicket | null> {
      const now = new Date(nowMs).toISOString();
      const { rows } = await db.execute(`UPDATE slack_link_tickets SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING *`, [await sha256Hex(token), now]);
      const r = rows[0];
      return r ? { orgId: String(r.org_id), teamId: String(r.team_id), slackUserId: String(r.slack_user_id), expiresAt: String(r.expires_at), usedAt: now } : null;
    },

    async managementChannel(orgId: string): Promise<ManagementChannel | null> {
      const { rows } = await db.execute(`SELECT * FROM org_management_channels WHERE org_id = $1`, [orgId]);
      return rows[0] ? mapChannel(rows[0]) : null;
    },
    async setManagementChannel(c: { orgId: string; teamId: string; channelId: string; name: string | null; createdByApp: boolean }): Promise<ManagementChannel> {
      const { rows } = await db.execute(
        `INSERT INTO org_management_channels (org_id, team_id, channel_id, name, created_by_app, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id) DO UPDATE SET team_id = excluded.team_id, channel_id = excluded.channel_id, name = excluded.name, created_by_app = excluded.created_by_app, updated_at = excluded.updated_at
         RETURNING *`,
        [c.orgId, c.teamId, c.channelId, c.name, c.createdByApp ? 1 : 0, new Date().toISOString()],
      );
      return mapChannel(rows[0]!);
    },
  };
}

export type SlackAdminRepository = ReturnType<typeof createSlackAdminRepository>;
