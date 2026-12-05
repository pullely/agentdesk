import type { AgentSummary, AgentTemplate } from "@saas/contracts/agents";
import {
  EMPTY_FILTER,
  facetCounts,
  filterAgents,
  galleryCategories,
  galleryTemplates,
  newAgentName,
  summarize,
  tabCounts,
} from "@web-console-next/components/agents/list-model";

// CR-4: the Agents list and the new-agent gallery.

const agent = (o: Partial<AgentSummary> & { id: string }): AgentSummary => ({
  name: o.id,
  avatarUrl: null,
  description: null,
  status: "live",
  draftVersion: 2,
  publishedVersion: 1,
  hasUnpublishedChanges: false,
  channels: [],
  toolsGranted: 0,
  runsThisWeek: 0,
  createdAt: "2026-12-01T00:00:00Z",
  ...o,
});
const mention = { teamId: "T1", channelId: "C1", trigger: "mention" } as AgentSummary["channels"][number];
const dm = { teamId: "T1", trigger: "dm" } as AgentSummary["channels"][number];

const AGENTS = [
  agent({ id: "oncall", name: "On-call copilot", description: "Answers pages", channels: [mention], runsThisWeek: 140, toolsGranted: 5 }),
  agent({ id: "triage", name: "Support triage", channels: [dm], hasUnpublishedChanges: true, runsThisWeek: 88 }),
  agent({ id: "docs", name: "Docs Q&A", status: "draft", publishedVersion: null }),
];

describe("filterAgents", () => {
  it("keeps everything with the empty filter", () => {
    expect(filterAgents(AGENTS, EMPTY_FILTER).map((a) => a.id)).toEqual(["oncall", "triage", "docs"]);
  });

  it("filters by tab", () => {
    expect(filterAgents(AGENTS, { ...EMPTY_FILTER, tab: "drafts" }).map((a) => a.id)).toEqual(["docs"]);
    expect(filterAgents(AGENTS, { ...EMPTY_FILTER, tab: "live" }).map((a) => a.id)).toEqual(["oncall", "triage"]);
  });

  it("ORs within a facet group and ANDs across groups", () => {
    const f = { ...EMPTY_FILTER, status: new Set(["draft", "unpublished"] as const) };
    expect(filterAgents(AGENTS, f).map((a) => a.id)).toEqual(["triage", "docs"]);
    const g = { ...f, answers: new Set(["none"] as const) };
    expect(filterAgents(AGENTS, g).map((a) => a.id)).toEqual(["docs"]);
  });

  it("searches name and description, case-insensitively", () => {
    expect(filterAgents(AGENTS, { ...EMPTY_FILTER, query: "PAGES" }).map((a) => a.id)).toEqual(["oncall"]);
    expect(filterAgents(AGENTS, { ...EMPTY_FILTER, query: "zzz" })).toEqual([]);
  });
});

describe("counts and summary", () => {
  it("counts tabs and facets within the tab", () => {
    expect(tabCounts(AGENTS)).toEqual({ all: 3, live: 2, drafts: 1 });
    const c = facetCounts(AGENTS, "live");
    expect(c.status).toEqual({ live: 2, draft: 0, unpublished: 1 });
    expect(c.answers).toMatchObject({ mention: 1, dm: 1, none: 0 });
  });

  it("summarises only what the API returns", () => {
    expect(summarize(AGENTS)).toEqual({ total: 3, live: 2, runsThisWeek: 228, unpublished: 1, notInSlack: 1 });
  });
});

describe("gallery", () => {
  const T = (id: string, name = id): AgentTemplate => ({ id, name, description: "", tools: "" });
  const TEMPLATES = [T("sre", "On-call copilot"), T("support"), T("docs"), T("release"), T("blank", "Start from scratch"), T("future")];

  it("puts templates in categories, blank excluded, unknown in Other", () => {
    expect(galleryTemplates(TEMPLATES, "all").map((t) => t.id)).toEqual(["sre", "support", "docs", "release", "future"]);
    expect(galleryTemplates(TEMPLATES, "oncall").map((t) => t.id)).toEqual(["sre"]);
    expect(galleryCategories(TEMPLATES)).toEqual([
      { id: "all", count: 5 },
      { id: "oncall", count: 1 },
      { id: "support", count: 1 },
      { id: "knowledge", count: 1 },
      { id: "engineering", count: 1 },
      { id: "other", count: 1 },
    ]);
  });

  it("names a new agent after its template, or New agent from scratch", () => {
    expect(newAgentName(TEMPLATES[0])).toBe("On-call copilot");
    expect(newAgentName(TEMPLATES[4])).toBe("New agent");
    expect(newAgentName(undefined)).toBe("New agent");
  });
});
