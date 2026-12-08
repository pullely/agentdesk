import type { JobSpec, PromptTrigger, StoreOp, StoreTrigger } from "@saas/contracts/jobs";

// agentdesk-agent-jobs JB-9: prompt and datastore triggers (design §2,
// §2.2). The facts an event carries, which of a job's triggers it matches
// and how long its debounce window is. The `where` filters of a store
// trigger are tested by the caller (the DO runs the datastore's compiled
// SQL over the new value), so the grammar is the datastore's exactly.

/** A fire carries at most this many events, the newest; the rest are counted. */
export const FIRE_EVENTS_MAX = 50;
export const DEBOUNCE_DEFAULT_SECONDS = { prompt: 0, store: 10 } as const;

export interface PromptEventFact {
  kind: "prompt";
  /** mpr_… */
  prompt: string;
  /** The button's value. */
  choice: string;
  /** The Slack user who clicked. */
  by_user: string;
  by_name: string | null;
  /** ISO time of the click. */
  at: string;
  /** Who posted the prompt: mcc_… for an MCP client, else turn or relay. */
  asked_by?: string | null;
}

export interface StoreEventFact {
  kind: "store";
  store: string;
  key: string;
  op: StoreOp;
  version: number;
  /** Who wrote: run:<id>, mcp:…, user:…, system:expiry. */
  by: string;
}

export type EventFact = PromptEventFact | StoreEventFact;

const STORE_OPS: readonly StoreOp[] = ["put", "update", "delete", "expire"];
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** The facts of an event as a caller sent them, checked; null if they are not a prompt or store event. */
export function eventFact(kind: unknown, facts: unknown): EventFact | null {
  if (!facts || typeof facts !== "object") return null;
  const f = facts as Record<string, unknown>;
  if (kind === "prompt" && f.kind === "prompt") {
    if (!str(f.prompt, 80) || !str(f.choice, 200) || !str(f.by_user, 80) || !str(f.at, 40)) return null;
    return {
      kind: "prompt",
      prompt: f.prompt,
      choice: f.choice,
      by_user: f.by_user,
      by_name: str(f.by_name, 200) ? f.by_name : null,
      at: f.at,
      asked_by: str(f.asked_by, 200) ? f.asked_by : null,
    };
  }
  if (kind === "store" && f.kind === "store") {
    if (!str(f.store, 40) || !str(f.key, 256) || !STORE_OPS.includes(f.op as StoreOp) || !str(f.by, 200)) return null;
    const version = typeof f.version === "number" && Number.isFinite(f.version) ? f.version : 0;
    return { kind: "store", store: f.store, key: f.key, op: f.op as StoreOp, version, by: f.by };
  }
  return null;
}

/** Does a prompt trigger take this answer? */
export function promptMatches(t: PromptTrigger, f: PromptEventFact): boolean {
  if (t.choices?.length && !t.choices.includes(f.choice)) return false;
  // "own" (the default): the prompts this agent posted, which are the only
  // ones its jobs are told of.
  if (Array.isArray(t.prompts) && !t.prompts.includes(f.prompt)) return false;
  if (t.asked_by && t.asked_by !== f.asked_by) return false;
  return true;
}

/** Does a store trigger take this write, before its `where` filters? */
export function storeMatches(t: StoreTrigger, f: StoreEventFact): boolean {
  return t.store === f.store && f.key.startsWith(t.prefix ?? "") && t.ops.includes(f.op);
}

/** The triggers of a job this event matches (store triggers before `where`). */
export function matchingTriggers(spec: JobSpec, f: EventFact): Array<PromptTrigger | StoreTrigger> {
  const out: Array<PromptTrigger | StoreTrigger> = [];
  for (const t of spec.triggers ?? []) {
    if (f.kind === "prompt" && t.kind === "prompt" && promptMatches(t, f)) out.push(t);
    if (f.kind === "store" && t.kind === "store" && storeMatches(t, f)) out.push(t);
  }
  return out;
}

/** A trigger's debounce window in seconds (design §2.2: 10 for store, 0 for prompt). */
export function debounceSeconds(t: PromptTrigger | StoreTrigger): number {
  return t.debounce_seconds ?? DEBOUNCE_DEFAULT_SECONDS[t.kind];
}

/** The slot of an event fired at once: the same event told twice fires once. */
export function eventSlot(f: EventFact): string {
  return f.kind === "prompt" ? `prompt:${f.prompt}` : `store:${f.store}/${f.key}@${f.version}:${f.op}`;
}

/** Append to a window's events, keeping the newest FIRE_EVENTS_MAX and counting the rest. */
export function appendEvent(list: EventFact[], dropped: number, f: EventFact): { events: EventFact[]; dropped: number } {
  const events = [...list, f];
  const over = Math.max(0, events.length - FIRE_EVENTS_MAX);
  return { events: events.slice(over), dropped: dropped + over };
}
