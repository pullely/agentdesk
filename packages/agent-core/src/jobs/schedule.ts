import type { JobTrigger } from "@saas/contracts/jobs";

import { nextTime, parseCron, type Cron } from "./cron";

// agentdesk-agent-jobs JB-2: slots (design §4). A time slot is
// "cron:<UTC minute>"; every cron and once entry of a job that falls due in
// the same minute shares it, so the job fires once with all their labels.

const MINUTE = 60_000;

export interface PlannedSlot {
  /** UTC ms, a minute boundary. */
  at: number;
  /** "cron:2026-12-08T03:30Z" */
  slot: string;
  reason: "cron" | "once";
  /** The due entries' labels, in trigger order, without repeats. */
  labels: string[];
  /** The due cron entries' params merged in trigger order. */
  params: Record<string, unknown>;
  /** The due entries' trigger ids, where they have one. */
  triggerIds: string[];
}

export function slotKey(at: number): string {
  const iso = new Date(Math.floor(at / MINUTE) * MINUTE).toISOString(); // 2026-12-08T03:30:00.000Z
  return `cron:${iso.slice(0, 16)}Z`;
}

export function slotTime(slot: string): number | null {
  const m = /^cron:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})Z$/.exec(slot);
  return m ? Date.parse(`${m[1]}:00Z`) : null;
}

type TimeTrigger = Extract<JobTrigger, { kind: "cron" | "once" }>;

const parsed = new WeakMap<object, Cron>();
function cronOf(t: Extract<JobTrigger, { kind: "cron" }>): Cron {
  let c = parsed.get(t);
  if (!c) {
    c = parseCron(t.expr);
    parsed.set(t, c);
  }
  return c;
}

function onceAt(t: Extract<JobTrigger, { kind: "once" }>): number {
  return Math.ceil(Date.parse(t.at) / MINUTE) * MINUTE;
}

function entryNext(t: TimeTrigger, tz: string, after: number): number | null {
  if (t.kind === "once") {
    const at = onceAt(t);
    return Number.isFinite(at) && at > after ? at : null;
  }
  return nextTime(cronOf(t), tz, after);
}

/** The job's next time slot strictly after `after`, or null if none. */
export function planNext(triggers: readonly JobTrigger[], tz: string, after: number): PlannedSlot | null {
  const timed = triggers.filter((t): t is TimeTrigger => t.kind === "cron" || t.kind === "once");
  let best: number | null = null;
  const due: TimeTrigger[] = [];
  for (const t of timed) {
    const at = entryNext(t, tz, after);
    if (at === null) continue;
    if (best === null || at < best) {
      best = at;
      due.length = 0;
      due.push(t);
    } else if (at === best) {
      due.push(t);
    }
  }
  if (best === null) return null;
  return slotFor(best, due);
}

function slotFor(at: number, due: TimeTrigger[]): PlannedSlot {
  const labels: string[] = [];
  const params: Record<string, unknown> = {};
  const triggerIds: string[] = [];
  let reason: "cron" | "once" = "once";
  for (const t of due) {
    if (t.label && !labels.includes(t.label)) labels.push(t.label);
    if (t.kind === "cron") {
      reason = "cron";
      if (t.params) Object.assign(params, t.params);
    }
    if (t.id) triggerIds.push(t.id);
  }
  return { at, slot: slotKey(at), reason, labels, params, triggerIds };
}

/**
 * Every slot in (from, to], oldest first, at most `max` — the slots an
 * outage missed (design §4, catch-up).
 */
export function slotsBetween(triggers: readonly JobTrigger[], tz: string, from: number, to: number, max = 1000): PlannedSlot[] {
  const out: PlannedSlot[] = [];
  let cursor = from;
  while (out.length < max) {
    const next = planNext(triggers, tz, cursor);
    if (!next || next.at > to) break;
    out.push(next);
    cursor = next.at;
  }
  return out;
}

/** The time entries (cron and once) of a trigger list. */
export function hasTimeTriggers(triggers: readonly JobTrigger[]): boolean {
  return triggers.some((t) => t.kind === "cron" || t.kind === "once");
}
