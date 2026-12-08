import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// agentdesk-slack-relay SR-5 — a relay is one MCP client's line to Slack: an
// agent, a channel, one thread. People's replies in it and clicks on its
// questions are events, read in order (by `seq`) with `wait` (design §6–7).

export type RelayStatus = "open" | "paused" | "stopped" | "ended";
export type RelayEventKind = "reply" | "answer" | "control" | "reminder" | "expired" | "store" | "job";

export interface Relay {
  id: string;
  orgId: string;
  projectId: string;
  clientId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  title: string;
  status: RelayStatus;
  statusLine: string | null;
  waitStartedAt: string | null;
  handoverAt: string | null;
  lastWaitAt: string | null;
  createdAt: string;
  lastEventAt: string | null;
  endedAt: string | null;
  /** SR-6: the last event seq wait handed out. */
  deliveredSeq: number;
}

export interface RelayEvent {
  seq: number;
  relayId: string;
  kind: RelayEventKind;
  slackUser: string | null;
  text: string | null;
  promptId: string | null;
  ts: string | null;
  createdAt: string;
}

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const now = () => new Date().toISOString();

const mapRelay = (r: SqlRow): Relay => ({
  id: String(r.id),
  orgId: String(r.org_id),
  projectId: String(r.project_id),
  clientId: String(r.client_id),
  teamId: String(r.team_id),
  channelId: String(r.channel_id),
  threadTs: String(r.thread_ts),
  title: String(r.title),
  status: r.status as RelayStatus,
  statusLine: s(r.status_line),
  waitStartedAt: s(r.wait_started_at),
  handoverAt: s(r.handover_at),
  lastWaitAt: s(r.last_wait_at),
  createdAt: String(r.created_at),
  lastEventAt: s(r.last_event_at),
  endedAt: s(r.ended_at),
  deliveredSeq: Number(r.delivered_seq ?? 0),
});

const mapEvent = (r: SqlRow): RelayEvent => ({
  seq: Number(r.seq),
  relayId: String(r.relay_id),
  kind: r.kind as RelayEventKind,
  slackUser: s(r.slack_user),
  text: s(r.text),
  promptId: s(r.prompt_id),
  ts: s(r.ts),
  createdAt: String(r.created_at),
});

export function createRelaysRepository(db: SqlExecutor) {
  return {
    async createRelay(r: { orgId: string; projectId: string; clientId: string; teamId: string; channelId: string; threadTs: string; title: string; statusLine?: string | null }): Promise<Relay> {
      const id = crypto.randomUUID();
      const { rows } = await db.execute(
        `INSERT INTO agent_relays (id, org_id, project_id, client_id, team_id, channel_id, thread_ts, title, status_line) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [id, r.orgId, r.projectId, r.clientId, r.teamId, r.channelId, r.threadTs, r.title, r.statusLine ?? null],
      );
      return mapRelay(rows[0]!);
    },
    /** A relay of this client: never another's. */
    async getRelay(orgId: string, clientId: string, id: string): Promise<Relay | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_relays WHERE org_id = $1 AND client_id = $2 AND id = $3`, [orgId, clientId, id]);
      return rows[0] ? mapRelay(rows[0]) : null;
    },
    /**
     * The most recently opened relay of this agent by a client the person
     * granted, whatever its status (a job's `relay: "latest"`, JB-10).
     */
    async latestRelayOf(orgId: string, projectId: string, grantedBy: string): Promise<Relay | null> {
      const { rows } = await db.execute(
        `SELECT r.* FROM agent_relays r JOIN agent_mcp_clients c ON c.id = r.client_id
         WHERE r.org_id = $1 AND r.project_id = $2 AND c.granted_by = $3 AND c.revoked_at IS NULL
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
        [orgId, projectId, grantedBy],
      );
      return rows[0] ? mapRelay(rows[0]) : null;
    },
    async getRelayById(id: string): Promise<Relay | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_relays WHERE id = $1`, [id]);
      return rows[0] ? mapRelay(rows[0]) : null;
    },
    /** The live relay whose thread this is (open or paused), for the gateway. */
    async relayForThread(teamId: string, channelId: string, threadTs: string): Promise<Relay | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_relays WHERE team_id = $1 AND channel_id = $2 AND thread_ts = $3 AND status IN ('open', 'paused')`, [teamId, channelId, threadTs]);
      return rows[0] ? mapRelay(rows[0]) : null;
    },
    /** live: open or paused. waitable: also stopped, until the session ends it (SR-7: its "stop" must reach it). */
    async listRelays(orgId: string, opts: { clientId?: string; live?: boolean; waitable?: boolean; limit?: number } = {}): Promise<Relay[]> {
      const where = ["org_id = $1"];
      const params: unknown[] = [orgId];
      if (opts.clientId) {
        params.push(opts.clientId);
        where.push(`client_id = $${params.length}`);
      }
      if (opts.live) where.push(`status IN ('open', 'paused')`);
      else if (opts.waitable) where.push(`status IN ('open', 'paused', 'stopped')`);
      params.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
      const { rows } = await db.execute(`SELECT * FROM agent_relays WHERE ${where.join(" AND ")} ORDER BY COALESCE(last_event_at, created_at) DESC LIMIT $${params.length}`, params);
      return rows.map(mapRelay);
    },
    async setStatusLine(id: string, line: string | null): Promise<void> {
      await db.execute(`UPDATE agent_relays SET status_line = $2 WHERE id = $1`, [id, line]);
    },
    async setStatus(id: string, status: RelayStatus): Promise<Relay | null> {
      const ended = status === "ended" || status === "stopped" ? now() : null;
      const { rows } = await db.execute(`UPDATE agent_relays SET status = $2, ended_at = COALESCE($3, ended_at) WHERE id = $1 RETURNING *`, [id, status, ended]);
      return rows[0] ? mapRelay(rows[0]) : null;
    },
    /** Record an event; a duplicate (same relay, kind and Slack ts) is ignored and returns null. */
    async addEvent(e: { relayId: string; kind: RelayEventKind; slackUser?: string | null; text?: string | null; promptId?: string | null; ts?: string | null }): Promise<RelayEvent | null> {
      const t = now();
      const { rows } = await db.execute(
        `INSERT INTO agent_relay_events (relay_id, kind, slack_user, text, prompt_id, ts, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (relay_id, kind, ts) DO NOTHING RETURNING *`,
        [e.relayId, e.kind, e.slackUser ?? null, e.text ?? null, e.promptId ?? null, e.ts ?? `e${t}`, t],
      );
      if (!rows[0]) return null;
      // An event ends the current wait: the next one starts the ten minutes again.
      await db.execute(`UPDATE agent_relays SET last_event_at = $2, wait_started_at = NULL, handover_at = NULL WHERE id = $1`, [e.relayId, t]);
      return mapEvent(rows[0]);
    },
    /** Events of these relays after `cursor` (a seq), oldest first. */
    async eventsAfter(relayIds: string[], cursor: number, limit = 50): Promise<RelayEvent[]> {
      if (!relayIds.length) return [];
      const marks = relayIds.map((_, i) => `$${i + 3}`).join(", ");
      const { rows } = await db.execute(`SELECT * FROM agent_relay_events WHERE seq > $1 AND relay_id IN (${marks}) ORDER BY seq LIMIT $2`, [cursor, Math.min(Math.max(limit, 1), 200), ...relayIds]);
      return rows.map(mapEvent);
    },
    async lastSeq(relayIds: string[]): Promise<number> {
      if (!relayIds.length) return 0;
      const marks = relayIds.map((_, i) => `$${i + 1}`).join(", ");
      const { rows } = await db.execute(`SELECT COALESCE(MAX(seq), 0) AS n FROM agent_relay_events WHERE relay_id IN (${marks})`, relayIds);
      return Number(rows[0]?.n ?? 0);
    },
    /** SR-6: a new question starts the wait clock again. */
    async resetWait(id: string): Promise<void> {
      await db.execute(`UPDATE agent_relays SET wait_started_at = NULL, handover_at = NULL WHERE id = $1`, [id]);
    },
    /** SR-6: events wait handed out; never moves back. */
    async markDelivered(id: string, seq: number): Promise<void> {
      await db.execute(`UPDATE agent_relays SET delivered_seq = MAX(delivered_seq, $2) WHERE id = $1`, [id, seq]);
    },
    /** SR-6: the wait clock (design §7). */
    async markWait(id: string, at: string, fields: { started?: boolean; handover?: boolean }): Promise<void> {
      await db.execute(
        `UPDATE agent_relays SET last_wait_at = $2,
           wait_started_at = CASE WHEN $3 = 1 AND wait_started_at IS NULL THEN $2 ELSE wait_started_at END,
           handover_at = CASE WHEN $4 = 1 THEN COALESCE(handover_at, $2) ELSE handover_at END
         WHERE id = $1`,
        [id, at, fields.started ? 1 : 0, fields.handover ? 1 : 0],
      );
    },
  };
}

export type RelaysRepository = ReturnType<typeof createRelaysRepository>;
