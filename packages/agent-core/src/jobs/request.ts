import type { HttpAction, JobTrigger } from "@saas/contracts/jobs";

import { planNext } from "./schedule";
import { renderTemplate } from "./template";
import { formatLocal, localDate, localParts } from "./tz";

// agentdesk-agent-jobs JB-4: what a fire sees and what it would send. The
// variables of design §6, the next times a preview lists, and the HTTP
// request rendered from an action. JB-4's :preview renders it with secrets
// shown as ‹secret NAME›; JB-5's sender renders the same with the values.

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export interface FireVarsInput {
  job: { id: string; name: string };
  agent: { id: string; name: string };
  orgId: string;
  tz: string;
  fire: {
    id: string;
    reason: string;
    /** UTC ms. */
    at: number;
    slot: string;
    labels: string[];
    events?: unknown[];
    /** Events past the 50 a fire carries (design §2.2). */
    eventsDropped?: number;
    firstToday?: boolean;
  };
  params?: Record<string, unknown>;
  dryRun?: boolean;
  /** NAME → value (or a placeholder in a preview). */
  secrets?: Record<string, string>;
  consoleFireUrl?: string;
}

/** The template variables of one fire (design §6). */
export function fireVars(i: FireVarsInput): Record<string, unknown> {
  const events = i.fire.events ?? [];
  return {
    job: { id: i.job.id, name: i.job.name },
    agent: { id: i.agent.id, name: i.agent.name },
    org: { id: i.orgId },
    fire: {
      id: i.fire.id,
      reason: i.fire.reason,
      at: new Date(i.fire.at).toISOString(),
      local: formatLocal(i.fire.at, i.tz),
      date: localDate(i.fire.at, i.tz),
      weekday: WEEKDAY_NAMES[localParts(i.fire.at, i.tz).weekday],
      slot: i.fire.slot,
      labels: i.fire.labels,
      first_today: i.fire.firstToday ?? true,
      events,
      events_dropped: i.fire.eventsDropped ?? 0,
    },
    event: events[0] ?? null,
    params: i.params ?? {},
    dry_run: i.dryRun ?? false,
    secret: i.secrets ?? {},
    console: { fire_url: i.consoleFireUrl ?? "" },
  };
}

export interface NextFire {
  at: string;
  local: string;
  labels: string[];
}

/** The next `count` time slots after `after`, UTC and local, with their labels. */
export function nextFires(triggers: readonly JobTrigger[], tz: string, after: number, count = 5): NextFire[] {
  const out: NextFire[] = [];
  let cursor = after;
  while (out.length < count) {
    const s = planNext(triggers, tz, cursor);
    if (!s) break;
    out.push({ at: new Date(s.at).toISOString(), local: formatLocal(s.at, tz), labels: s.labels });
    cursor = s.at;
  }
  return out;
}

export interface RenderedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

/** A secret as a preview shows it. */
export const secretPlaceholder = (name: string) => `‹secret ${name}›`;

/**
 * The request an http action sends for these variables. The URL's
 * insertions are URL-encoded, headers lose control characters, a JSON body
 * is escaped by position and must parse (renderTemplate). Throws
 * TemplateError.
 */
export function renderHttpRequest(action: HttpAction, vars: Record<string, unknown>): RenderedRequest {
  const url = renderTemplate(action.url, vars, "url");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(action.headers)) headers[name] = renderTemplate(value, vars, "header");
  let body: string | null = null;
  if (action.body !== undefined && action.method !== "GET") {
    body = renderTemplate(action.body, vars, action.content_type === "application/json" ? "json" : "text");
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = action.content_type;
  }
  return { method: action.method, url, headers, body };
}
