"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Plus, Search, SlidersHorizontal } from "lucide-react";
import type { AgentSummary, SlackBinding } from "@saas/contracts/agents";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { agentColor, initials } from "./identity";
import { NewAgentGallery } from "./new-agent-gallery";
import {
  ANSWER_LABELS,
  EMPTY_FILTER,
  STATUS_LABELS,
  facetCounts,
  filterAgents,
  summarize,
  tabCounts,
  type AnswerFacet,
  type ListFilter,
  type ListTab,
  type StatusFacet,
} from "./list-model";

// agentdesk console redesign (CR-4, design §3): the home of the product, laid
// out as a filterable list — tabs, a summary row, facets and a table.

function bindingLabel(c: SlackBinding): string {
  if (c.trigger === "dm") return "Direct messages";
  if (c.trigger === "command") return `/agent ${c.commandSlug ?? ""}`.trim();
  return `${c.trigger === "all" ? "Every message" : "@mention"} in ${c.channelId}`;
}

function whereLabel(a: AgentSummary): string {
  if (a.channels.length === 0) return "Not in Slack yet";
  const one = bindingLabel(a.channels[0]!);
  return a.channels.length > 1 ? `${one} +${a.channels.length - 1}` : one;
}

function StatusBadge({ a }: { a: AgentSummary }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Badge variant={a.status === "live" ? "success" : "secondary"} className="gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
        {a.status === "live" ? "Live" : "Draft"}
      </Badge>
      {a.status === "live" && a.hasUnpublishedChanges ? (
        <span className="whitespace-nowrap text-xs text-warning-foreground">Unpublished changes</span>
      ) : null}
    </span>
  );
}

export function AgentsList({ orgId, orgSlug, startOpen = false }: { orgId: string; orgSlug: string; startOpen?: boolean }) {
  const { client } = useSession();
  const router = useRouter();
  const agents = useApiQuery(["agents", "list", orgId], () => wrap(() => client.agents.listAgents(orgId)));
  const slack = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const keys = useApiQuery(["agents", "keys", orgId], () => wrap(() => client.agents.listModelKeys(orgId)));
  const connectors = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));

  const [filter, setFilter] = React.useState<ListFilter>(EMPTY_FILTER);
  const [galleryOpen, setGalleryOpen] = React.useState(startOpen);
  const [facetsOpen, setFacetsOpen] = React.useState(false);

  const all = agents.data ?? [];
  const rows = filterAgents(all, filter);
  const tabs = tabCounts(all);
  const counts = facetCounts(all, filter.tab);
  const sum = summarize(all);

  const setup = [
    { title: "Connect Slack", done: (slack.data ?? []).some((i) => i.status === "active"), desc: "Where your agents answer" },
    { title: "Choose a model", done: true, desc: (keys.data ?? []).length ? "Workers AI and your own keys" : "Workers AI is included" },
    { title: "Connect tools", done: (connectors.data ?? []).length > 0, desc: "GitHub, Linear or any MCP server" },
  ];
  const doneCount = setup.filter((s) => s.done).length;
  const filtered = filter.status.size > 0 || filter.answers.size > 0 || filter.query.trim() !== "";

  const toggle = <K extends "status" | "answers">(key: K, value: K extends "status" ? StatusFacet : AnswerFacet) =>
    setFilter((f) => {
      const next = new Set(f[key] as ReadonlySet<string>);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return { ...f, [key]: next };
    });
  const openGallery = (o: boolean) => {
    setGalleryOpen(o);
    // `/agents/new` opens the gallery; closing it lands on the list.
    if (!o && startOpen) router.replace(`/orgs/${orgSlug}/agents`);
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Agents</h1>
          <p className="mt-1 text-muted-foreground">Each agent answers in Slack with its own instructions, model and tools.</p>
        </div>
        <Button onClick={() => openGallery(true)}>
          <Plus /> New agent
        </Button>
      </div>

      <div role="tablist" aria-label="Agents" className="-mt-1 flex gap-1 overflow-x-auto border-b">
        {(
          [
            ["all", "All agents"],
            ["live", "Live"],
            ["drafts", "Drafts"],
          ] as [ListTab, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={filter.tab === id}
            onClick={() => setFilter((f) => ({ ...f, tab: id }))}
            className={cn(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
              filter.tab === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
            <span className="ml-1.5 text-xs text-muted-foreground">{tabs[id]}</span>
          </button>
        ))}
      </div>

      {all.length > 0 ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Figure label="Live agents" value={sum.live} hint={`of ${sum.total}`} />
          <Figure label="Runs this week" value={sum.runsThisWeek} hint="across every agent" />
          <Figure label="Unpublished changes" value={sum.unpublished} hint="live agents with a newer draft" />
          <Figure label="Not in Slack yet" value={sum.notInSlack} hint="no channel chosen" />
        </div>
      ) : null}

      {doneCount < 3 ? (
        <div className="flex flex-col gap-4 rounded-lg border bg-card p-5 lg:flex-row lg:items-center lg:gap-5">
          <div className="lg:min-w-[220px] lg:flex-1">
            <h2 className="text-base">Finish setting up</h2>
            <p className="text-sm text-muted-foreground">{doneCount} of 3 done. Agents answer in Slack once a workspace is connected.</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:flex-[2]">
            {setup.map((s) => (
              <Link key={s.title} href={`/orgs/${orgSlug}/connections`} className="rounded-md border p-3 transition-colors hover:border-primary">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span className={s.done ? "inline-flex h-5 w-5 items-center justify-center rounded-full bg-success text-success-foreground" : "inline-block h-5 w-5 rounded-full border-2 border-input"}>
                    {s.done ? <Check className="h-3 w-3" /> : null}
                  </span>
                  {s.title}
                </div>
                <div className="mt-1 text-[13px] text-muted-foreground">{s.desc}</div>
              </Link>
            ))}
          </div>
        </div>
      ) : null}

      {agents.error ? <p className="text-sm text-destructive">{agents.error.message}</p> : null}

      {!agents.loading && all.length === 0 && !agents.error ? (
        <div className="space-y-3 rounded-lg border bg-card p-8 text-center">
          <h2 className="text-lg">Create your first agent</h2>
          <p className="text-muted-foreground">Start from a template (on-call copilot, support triage or docs Q&amp;A) and try it before anyone in Slack sees it.</p>
          <Button onClick={() => openGallery(true)}>New agent</Button>
        </div>
      ) : null}

      {all.length > 0 ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
          <aside className={cn("text-sm md:block", facetsOpen ? "block" : "hidden")} aria-label="Filters">
            <FacetGroup
              title="Status"
              onClear={filter.status.size ? () => setFilter((f) => ({ ...f, status: new Set() })) : undefined}
            >
              {(Object.keys(STATUS_LABELS) as StatusFacet[]).map((s) => (
                <FacetOption key={s} label={STATUS_LABELS[s]} count={counts.status[s]} checked={filter.status.has(s)} onChange={() => toggle("status", s)} />
              ))}
            </FacetGroup>
            <FacetGroup
              title="Answers"
              onClear={filter.answers.size ? () => setFilter((f) => ({ ...f, answers: new Set() })) : undefined}
            >
              {(Object.keys(ANSWER_LABELS) as AnswerFacet[])
                .filter((s) => counts.answers[s] > 0 || filter.answers.has(s))
                .map((s) => (
                  <FacetOption key={s} label={ANSWER_LABELS[s]} count={counts.answers[s]} checked={filter.answers.has(s)} onChange={() => toggle("answers", s)} />
                ))}
            </FacetGroup>
          </aside>

          <section className="min-w-0 space-y-3">
            <div className="flex gap-2">
              <label className="flex h-9 flex-1 items-center gap-2 rounded-md border border-input bg-card px-2.5">
                <Search className="h-4 w-4 text-muted-foreground" />
                <input
                  id="agents-search"
                  value={filter.query}
                  onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
                  placeholder="Search by name or description"
                  className="h-full flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted-foreground"
                />
              </label>
              <Button variant="outline" className="h-9 md:hidden" onClick={() => setFacetsOpen((o) => !o)} aria-expanded={facetsOpen}>
                <SlidersHorizontal /> Filters
              </Button>
            </div>

            <div className="overflow-x-auto rounded-lg border bg-card">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b bg-muted text-left text-xs text-muted-foreground">
                    <th className="px-3 py-2.5 font-semibold">Agent</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Answers</th>
                    <th className="hidden px-3 py-2.5 text-right font-semibold lg:table-cell">Tools</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">Runs this week</th>
                    <th className="hidden px-3 py-2.5 text-right font-semibold xl:table-cell">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => (
                    <tr
                      key={a.id}
                      onClick={() => router.push(`/orgs/${orgSlug}/agents/${a.id}`)}
                      className="cursor-pointer border-b last:border-0 hover:bg-muted"
                    >
                      <td className="px-3 py-2.5">
                        <Link href={`/orgs/${orgSlug}/agents/${a.id}`} className="flex items-center gap-2.5 focus:outline-none" onClick={(e) => e.stopPropagation()}>
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-[13px] font-semibold text-white" style={{ background: agentColor(a.id) }}>
                            {initials(a.name)}
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate font-semibold">{a.name}</span>
                            {a.description ? <span className="block max-w-[240px] truncate text-[13px] text-muted-foreground">{a.description}</span> : null}
                          </span>
                        </Link>
                      </td>
                      <td className="px-3 py-2.5"><StatusBadge a={a} /></td>
                      <td className="px-3 py-2.5">{whereLabel(a)}</td>
                      <td className="hidden px-3 py-2.5 text-right tabular-nums lg:table-cell">{a.toolsGranted}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{a.runsThisWeek}</td>
                      <td className="hidden whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground xl:table-cell">
                        {new Date(a.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground">
                  No agents match.{" "}
                  {filtered ? (
                    <button className="font-semibold text-primary" onClick={() => setFilter({ ...EMPTY_FILTER, tab: filter.tab })}>
                      Clear filters
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}

      <NewAgentGallery orgId={orgId} orgSlug={orgSlug} open={galleryOpen} onOpenChange={openGallery} />
    </div>
  );
}

function Figure({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="rounded-lg border bg-card px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}

function FacetGroup({ title, onClear, children }: { title: string; onClear: (() => void) | undefined; children: React.ReactNode }) {
  return (
    <div className="border-b py-2.5 first:pt-0">
      <div className="mb-1.5 flex items-center justify-between">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {onClear ? (
          <button className="text-xs text-primary" onClick={onClear}>
            Clear
          </button>
        ) : null}
      </div>
      {children}
    </div>
  );
}

function FacetOption({ label, count, checked, onChange }: { label: string; count: number; checked: boolean; onChange: () => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 hover:bg-muted">
      <input type="checkbox" checked={checked} onChange={onChange} className="h-4 w-4 accent-[hsl(var(--primary))]" />
      <span className="flex-1">{label}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
    </label>
  );
}
