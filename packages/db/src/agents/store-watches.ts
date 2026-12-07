import type { SqlExecutor, SqlRow } from "../d1/executor.js";
import { uuidToHex } from "../ids/index.js";

// agentdesk-agent-datastore DS-10 — a relay watching a store (design §10).
// A watch belongs to one MCP client's relay; after a write to the store
// commits, the store's AgentStore calls emitStoreEvents, which writes one
// `store` relay event per watching relay. Never the value; never for the
// client that wrote; quick changes to one key collapse into the latest
// event the relay has not been given. A watch ends with its relay (or
// after WATCH_TTL_MS).

export const WATCHES_PER_RELAY = 5;
export const WATCH_TTL_MS = 7 * 24 * 3600 * 1000;

export interface StoreWatch {
  id: string;
  orgId: string;
  clientId: string;
  relayId: string;
  ownerProjectId: string;
  store: string;
  prefix: string | null;
  createdAt: string;
  expiresAt: string;
}

/** One committed change, as a watch sees it. */
export interface StoreChangeEvent {
  key: string;
  op: "put" | "update" | "delete";
  version: number;
  /** run:<id>, mcp:mcc_<hex> or user:<id>. */
  by: string;
}

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const now = () => new Date().toISOString();

const mapWatch = (r: SqlRow): StoreWatch => ({
  id: String(r.id),
  orgId: String(r.org_id),
  clientId: String(r.client_id),
  relayId: String(r.relay_id),
  ownerProjectId: String(r.owner_project_id),
  store: String(r.store),
  prefix: s(r.prefix),
  createdAt: String(r.created_at),
  expiresAt: String(r.expires_at),
});

/** How an MCP client signs its writes (agent-mcp-worker's mcpWriter). */
export const mcpWriterOf = (clientId: string) => `mcp:mcc_${uuidToHex(clientId)}`;

export class WatchRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchRefusal";
  }
}

export function createStoreWatchesRepository(db: SqlExecutor) {
  return {
    /**
     * Watch a store from a relay. The same relay, store and prefix again is
     * the existing watch, its 7 days started again. Throws WatchRefusal past
     * WATCHES_PER_RELAY.
     */
    async addWatch(w: { orgId: string; clientId: string; relayId: string; ownerProjectId: string; store: string; prefix: string | null }): Promise<{ watch: StoreWatch; created: boolean }> {
      const t = now();
      const expires = new Date(Date.now() + WATCH_TTL_MS).toISOString();
      const { rows: same } = await db.execute(
        `UPDATE agent_store_watches SET expires_at = $6
         WHERE relay_id = $1 AND owner_project_id = $2 AND store = $3 AND COALESCE(prefix, '') = COALESCE($4, '') AND org_id = $5 RETURNING *`,
        [w.relayId, w.ownerProjectId, w.store, w.prefix, w.orgId, expires],
      );
      if (same[0]) return { watch: mapWatch(same[0]), created: false };
      const { rows: n } = await db.execute(`SELECT COUNT(*) AS n FROM agent_store_watches WHERE relay_id = $1 AND expires_at > $2`, [w.relayId, t]);
      if (Number(n[0]?.n ?? 0) >= WATCHES_PER_RELAY) throw new WatchRefusal(`A relay watches at most ${WATCHES_PER_RELAY} stores; unwatch one first.`);
      const { rows } = await db.execute(
        `INSERT INTO agent_store_watches (id, org_id, client_id, relay_id, owner_project_id, store, prefix, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [crypto.randomUUID(), w.orgId, w.clientId, w.relayId, w.ownerProjectId, w.store, w.prefix, t, expires],
      );
      return { watch: mapWatch(rows[0]!), created: true };
    },

    async getWatch(orgId: string, clientId: string, id: string): Promise<StoreWatch | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_store_watches WHERE id = $1 AND org_id = $2 AND client_id = $3`, [id, orgId, clientId]);
      return rows[0] ? mapWatch(rows[0]) : null;
    },

    /** A client's own watch only. */
    async removeWatch(orgId: string, clientId: string, id: string): Promise<StoreWatch | null> {
      const { rows } = await db.execute(`DELETE FROM agent_store_watches WHERE id = $1 AND org_id = $2 AND client_id = $3 RETURNING *`, [id, orgId, clientId]);
      return rows[0] ? mapWatch(rows[0]) : null;
    },

    /** A watch ends with its relay. */
    async removeRelayWatches(relayId: string): Promise<StoreWatch[]> {
      const { rows } = await db.execute(`DELETE FROM agent_store_watches WHERE relay_id = $1 RETURNING *`, [relayId]);
      return rows.map(mapWatch);
    },

    async relayWatches(relayId: string): Promise<StoreWatch[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_store_watches WHERE relay_id = $1 AND expires_at > $2 ORDER BY created_at`, [relayId, now()]);
      return rows.map(mapWatch);
    },

    /** Whether anything watches the store now (the AgentStore asks before it emits). */
    async isWatched(ownerProjectId: string, store: string): Promise<boolean> {
      const { rows } = await db.execute(`SELECT 1 AS ok FROM agent_store_watches WHERE owner_project_id = $1 AND store = $2 AND expires_at > $3 LIMIT 1`, [ownerProjectId, store, now()]);
      return rows.length > 0;
    },

    /**
     * After a committed change: one `store` event per watching relay that is
     * open or paused, whose prefix the key has, and whose client did not
     * write it. An event for the same key the relay has not been given yet
     * is replaced, so quick changes collapse into the latest. Returns the
     * relays told.
     */
    async emitStoreEvents(q: { orgId: string; ownerProjectId: string; store: string }, change: StoreChangeEvent): Promise<string[]> {
      const t = now();
      const { rows } = await db.execute(
        `SELECT w.relay_id AS relay_id, w.client_id AS client_id, w.prefix AS prefix
         FROM agent_store_watches w JOIN agent_relays r ON r.id = w.relay_id AND r.status IN ('open', 'paused')
         WHERE w.org_id = $1 AND w.owner_project_id = $2 AND w.store = $3 AND w.expires_at > $4`,
        [q.orgId, q.ownerProjectId, q.store, t],
      );
      const relays = new Set<string>();
      for (const r of rows) {
        const prefix = s(r.prefix);
        if (prefix && !change.key.startsWith(prefix)) continue;
        if (change.by === mcpWriterOf(String(r.client_id))) continue;
        relays.add(String(r.relay_id));
      }
      const collapse = `${q.ownerProjectId}/${q.store}/${change.key}`;
      const text = JSON.stringify({ owner: q.ownerProjectId, store: q.store, key: change.key, op: change.op, version: change.version, by: change.by });
      for (const relayId of relays) {
        await db.execute(
          `DELETE FROM agent_relay_events WHERE relay_id = $1 AND kind = 'store' AND collapse_key = $2
             AND seq > (SELECT delivered_seq FROM agent_relays WHERE id = $1)`,
          [relayId, collapse],
        );
        await db.execute(
          `INSERT INTO agent_relay_events (relay_id, kind, text, ts, created_at, collapse_key) VALUES ($1, 'store', $2, $3, $4, $5)`,
          [relayId, text, `store:${crypto.randomUUID()}`, t, collapse],
        );
        // An event ends the current wait, as a reply does.
        await db.execute(`UPDATE agent_relays SET last_event_at = $2, wait_started_at = NULL, handover_at = NULL WHERE id = $1`, [relayId, t]);
      }
      return [...relays];
    },
  };
}

export type StoreWatchesRepository = ReturnType<typeof createStoreWatchesRepository>;
