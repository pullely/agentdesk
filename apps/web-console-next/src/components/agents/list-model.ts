/**
 * The Agents list's pure model (CR-4, design §3–4 of
 * agentdesk-console-redesign): tabs, facets, search, the summary row and the
 * template gallery's categories. Dependency-free so it is unit-testable.
 *
 * Only what `AgentSummary` carries is used: there is no owner, last-run time
 * or per-day run series in the API, so the list has no owner facet and no
 * sparkline (design §5, the data rule).
 */

import type { AgentSummary, AgentTemplate } from "@saas/contracts/agents";

export type ListTab = "all" | "live" | "drafts";
export type StatusFacet = "live" | "draft" | "unpublished";
export type AnswerFacet = "mention" | "all" | "dm" | "command" | "relay" | "none";

export interface ListFilter {
  tab: ListTab;
  status: ReadonlySet<StatusFacet>;
  answers: ReadonlySet<AnswerFacet>;
  query: string;
}

export const EMPTY_FILTER: ListFilter = { tab: "all", status: new Set(), answers: new Set(), query: "" };

export const STATUS_LABELS: Record<StatusFacet, string> = {
  live: "Live",
  draft: "Draft",
  unpublished: "Unpublished changes",
};

export const ANSWER_LABELS: Record<AnswerFacet, string> = {
  mention: "@mention",
  all: "Every message",
  dm: "Direct messages",
  command: "Slash command",
  relay: "Relay",
  none: "Not in Slack yet",
};

type Agent = Pick<AgentSummary, "name" | "description" | "status" | "hasUnpublishedChanges" | "channels" | "toolsGranted" | "runsThisWeek">;

export function statusFacets(a: Agent): StatusFacet[] {
  const out: StatusFacet[] = [a.status];
  if (a.status === "live" && a.hasUnpublishedChanges) out.push("unpublished");
  return out;
}

export function answerFacets(a: Agent): AnswerFacet[] {
  if (a.channels.length === 0) return ["none"];
  return [...new Set(a.channels.map((c) => c.trigger))];
}

function inTab(a: Agent, tab: ListTab): boolean {
  return tab === "all" || (tab === "live" ? a.status === "live" : a.status === "draft");
}

function matches(a: Agent, f: ListFilter): boolean {
  if (f.status.size && !statusFacets(a).some((s) => f.status.has(s))) return false;
  if (f.answers.size && !answerFacets(a).some((s) => f.answers.has(s))) return false;
  const q = f.query.trim().toLowerCase();
  if (q && !`${a.name} ${a.description ?? ""}`.toLowerCase().includes(q)) return false;
  return true;
}

/** Tab, then facets (OR within a group, AND across groups), then search. */
export function filterAgents<T extends Agent>(agents: readonly T[], f: ListFilter): T[] {
  return agents.filter((a) => inTab(a, f.tab) && matches(a, f));
}

export function tabCounts(agents: readonly Agent[]): Record<ListTab, number> {
  return {
    all: agents.length,
    live: agents.filter((a) => a.status === "live").length,
    drafts: agents.filter((a) => a.status === "draft").length,
  };
}

/** Facet counts within the current tab, so the numbers match what a click shows. */
export function facetCounts(agents: readonly Agent[], tab: ListTab): {
  status: Record<StatusFacet, number>;
  answers: Record<AnswerFacet, number>;
} {
  const status: Record<StatusFacet, number> = { live: 0, draft: 0, unpublished: 0 };
  const answers: Record<AnswerFacet, number> = { mention: 0, all: 0, dm: 0, command: 0, relay: 0, none: 0 };
  for (const a of agents) {
    if (!inTab(a, tab)) continue;
    for (const s of statusFacets(a)) status[s]++;
    for (const s of answerFacets(a)) answers[s]++;
  }
  return { status, answers };
}

export interface ListSummary {
  total: number;
  live: number;
  runsThisWeek: number;
  unpublished: number;
  notInSlack: number;
}

export function summarize(agents: readonly Agent[]): ListSummary {
  return {
    total: agents.length,
    live: agents.filter((a) => a.status === "live").length,
    runsThisWeek: agents.reduce((n, a) => n + a.runsThisWeek, 0),
    unpublished: agents.filter((a) => a.status === "live" && a.hasUnpublishedChanges).length,
    notInSlack: agents.filter((a) => a.channels.length === 0).length,
  };
}

/* ---------- the new-agent gallery ---------- */

export type TemplateCategory = "all" | "oncall" | "support" | "knowledge" | "engineering" | "other";

export const CATEGORY_LABELS: Record<TemplateCategory, string> = {
  all: "All templates",
  oncall: "On-call and incidents",
  support: "Support",
  knowledge: "Knowledge",
  engineering: "Engineering",
  other: "Other",
};

/** bots-worker's template ids (apps/bots-worker/src/agents.ts); new ones land in Other. */
const TEMPLATE_CATEGORY: Record<string, Exclude<TemplateCategory, "all">> = {
  sre: "oncall",
  support: "support",
  docs: "knowledge",
  release: "engineering",
};

export const BLANK_TEMPLATE = "blank";

export function categoryOf(templateId: string): Exclude<TemplateCategory, "all"> {
  return TEMPLATE_CATEGORY[templateId] ?? "other";
}

/** The gallery's cards: every template but blank (which is the Start from scratch card), in a category. */
export function galleryTemplates(templates: readonly AgentTemplate[], category: TemplateCategory): AgentTemplate[] {
  return templates.filter((t) => t.id !== BLANK_TEMPLATE && (category === "all" || categoryOf(t.id) === category));
}

/** Categories that have at least one template, with counts, "all" first. */
export function galleryCategories(templates: readonly AgentTemplate[]): { id: TemplateCategory; count: number }[] {
  const cards = galleryTemplates(templates, "all");
  const order: Exclude<TemplateCategory, "all">[] = ["oncall", "support", "knowledge", "engineering", "other"];
  return [
    { id: "all" as const, count: cards.length },
    ...order.map((id) => ({ id, count: cards.filter((t) => categoryOf(t.id) === id).length })).filter((c) => c.count > 0),
  ];
}

/** The name a new agent starts with: the template's, or "New agent" for blank. */
export function newAgentName(template: AgentTemplate | undefined): string {
  return !template || template.id === BLANK_TEMPLATE ? "New agent" : template.name;
}
