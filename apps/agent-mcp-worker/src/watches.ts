import { checkStoreName, DatastoreError, KEY_MAX_LENGTH } from "@saas/agent-core/datastore";
import { agentFromPublicId, createRelaysRepository, createStoreWatchesRepository, prepareStoreCall, StoreRefusal, WatchRefusal, type McpClient, type Relay, type StoreWatch } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import { parsePublicId, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { publicRelayId } from "./relays.js";
import { publicAgentId, ToolError, type ToolDef } from "./tools.js";

// agentdesk-agent-datastore DS-10 — a relay watching a store (design §10).
// store_watch ties one of this connection's relays to a store (its own
// agent's, or one shared with it); after a change commits, the store's
// AgentStore writes a `store` event that wait returns — the key, the op,
// the version and who wrote it, never the value. The connection's own
// writes are not reported back to it. A watch ends with its relay.

const agentArg = { agent: { type: "string", description: "Which agent to act as: its id (prj_…) or name. Optional when the connection has one agent." } };

export const WATCH_TOOLS: ToolDef[] = [
  {
    name: "store_watch",
    capability: "store.read",
    write: false,
    description:
      "Watch a store from a relay: each change someone else makes to it (optionally only keys with a prefix) comes back from wait as a store event with the key, op and version, never the value; read it with store_get. Quick changes to one key arrive as one event. Ends with the relay.",
    inputSchema: {
      type: "object",
      properties: {
        ...agentArg,
        store: { type: "string", description: "The store's name, e.g. drafts." },
        prefix: { type: "string", maxLength: KEY_MAX_LENGTH, description: "Only keys that start with this." },
        relay: { type: "string", description: "The relay (rly_…) whose wait gets the events. Optional when the agent has one open relay on this connection." },
        owner: { type: "string", description: "Another agent's id (prj_…) whose store was shared with this agent. Omit for the agent's own store." },
      },
      required: ["store"],
      additionalProperties: false,
    },
  },
  {
    name: "store_unwatch",
    capability: "store.read",
    write: false,
    description: "Stop a watch store_watch started.",
    inputSchema: { type: "object", properties: { ...agentArg, watch: { type: "string", description: "The watch id (sw_…)." } }, required: ["watch"], additionalProperties: false },
  },
];

const WATCH_TOOL_SET = new Set(WATCH_TOOLS.map((t) => t.name));
export const isWatchTool = (name: string) => WATCH_TOOL_SET.has(name);
export const WATCH_STEP_NAMES = WATCH_TOOLS.map((t) => `mcp.${t.name}`);

export const publicWatchId = (id: string) => toPublicId("sw", id);

function publicWatch(w: StoreWatch, relay: Relay | null): Record<string, unknown> {
  return {
    watch: publicWatchId(w.id),
    relay: publicRelayId(w.relayId),
    owner: publicAgentId(w.ownerProjectId),
    store: w.store,
    prefix: w.prefix,
    expires: w.expiresAt,
    ...(relay ? { relay_status: relay.status } : {}),
  };
}

/** The relay the events go to: the one named, else the agent's only live relay on this connection. */
async function watchRelay(db: SqlExecutor, orgId: string, client: Pick<McpClient, "id">, projectId: string, arg: unknown): Promise<Relay> {
  const relays = createRelaysRepository(db);
  if (typeof arg === "string" && arg.trim()) {
    const id = parsePublicId(arg.trim(), "rly");
    const relay = id ? await relays.getRelay(orgId, client.id, id) : null;
    if (!relay || relay.projectId !== projectId) throw new ToolError("No such relay for this connection and agent.");
    if (relay.status !== "open" && relay.status !== "paused") throw new ToolError(`That relay is ${relay.status}; start a new one with relay_start.`);
    return relay;
  }
  const live = (await relays.listRelays(orgId, { clientId: client.id, live: true })).filter((r) => r.projectId === projectId);
  if (live.length === 1) return live[0]!;
  throw new ToolError(live.length ? "This agent has several open relays on this connection: say which with relay." : "A watch needs an open relay: start one with relay_start, then watch.");
}

/** Tell the owner's AgentStore its watch list changed (it caches "is anyone watching" for a minute). */
async function notifyStore(env: Env, orgId: string, ownerProjectId: string, store: string): Promise<void> {
  if (!env.AGENT_RUNTIME) return;
  try {
    await env.AGENT_RUNTIME.fetch("https://agent-runtime.internal/internal/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgId, projectId: ownerProjectId, op: "watches_changed", store }),
    });
  } catch (e) {
    // The cache expires within a minute anyway.
    console.error("agent-mcp: watches_changed failed", (e as Error).message);
  }
}

/** Run store_watch or store_unwatch as the agent. Capability and rate were checked by the caller. */
export async function runWatchTool(env: Env, db: SqlExecutor, orgId: string, client: Pick<McpClient, "id">, projectId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const watches = createStoreWatchesRepository(db);
  if (name === "store_unwatch") {
    const id = parsePublicId(String(args.watch ?? ""), "sw");
    const w = id ? await watches.getWatch(orgId, client.id, id) : null;
    if (!w) throw new ToolError("No such watch for this connection.");
    await watches.removeWatch(orgId, client.id, w.id);
    await notifyStore(env, orgId, w.ownerProjectId, w.store);
    return { watch: publicWatchId(w.id), removed: true };
  }
  if (name !== "store_watch") throw new ToolError(`Unknown tool: ${name}`);

  let store: string;
  try {
    store = checkStoreName(args.store);
  } catch (e) {
    throw new ToolError(e instanceof DatastoreError ? e.message : "Name a store.");
  }
  const prefix = typeof args.prefix === "string" && args.prefix !== "" ? args.prefix : null;
  if (prefix !== null && prefix.length > KEY_MAX_LENGTH) throw new ToolError(`prefix is at most ${KEY_MAX_LENGTH} characters.`);
  const ownerArg = typeof args.owner === "string" && args.owner.trim() ? args.owner.trim() : null;
  const owner = ownerArg ? agentFromPublicId(ownerArg) : projectId;
  if (!owner) throw new ToolError(`No agent "${ownerArg}". Use the owner id store_list_stores shows for a shared store.`);
  // Read access to the store, as a list would need: the agent's own, or shared with it.
  try {
    await prepareStoreCall(db, { orgId, actorProjectId: projectId, ownerProjectId: owner, op: "list", store });
  } catch (e) {
    if (e instanceof StoreRefusal) throw new ToolError(e.message);
    throw e;
  }
  const relay = await watchRelay(db, orgId, client, projectId, args.relay);
  let added;
  try {
    added = await watches.addWatch({ orgId, clientId: client.id, relayId: relay.id, ownerProjectId: owner, store, prefix });
  } catch (e) {
    if (e instanceof WatchRefusal) throw new ToolError(e.message);
    throw e;
  }
  await notifyStore(env, orgId, owner, store);
  return {
    ...publicWatch(added.watch, relay),
    created: added.created,
    next: "Changes others make come back from wait as kind store events (never the value): read the item with store_get. Your own writes are not reported.",
  };
}

/** relay_end: the relay's watches end with it. */
export async function endRelayWatches(env: Env, db: SqlExecutor, orgId: string, relayId: string): Promise<number> {
  const removed = await createStoreWatchesRepository(db).removeRelayWatches(relayId);
  const seen = new Set<string>();
  for (const w of removed) {
    const k = `${w.ownerProjectId}/${w.store}`;
    if (seen.has(k)) continue;
    seen.add(k);
    await notifyStore(env, orgId, w.ownerProjectId, w.store);
  }
  return removed.length;
}
