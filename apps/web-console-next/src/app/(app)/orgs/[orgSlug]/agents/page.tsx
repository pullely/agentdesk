"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Check, Plus } from "lucide-react";
import type { AgentSummary } from "@saas/contracts/agents";
import { OrgScope } from "@/components/shell/org-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { agentColor, initials } from "@/components/agents/identity";

// agentdesk (AD-16) — the home of the product: every agent in the org, and
// what is left to set up before they can answer in Slack.

export default function AgentsHome() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Inner orgId={org.id} orgSlug={orgSlug} />}</OrgScope>;
}

function whereLabel(a: AgentSummary): string {
  if (a.channels.length === 0) return "Not in Slack yet";
  const c = a.channels[0]!;
  const one = c.trigger === "dm" ? "Direct messages" : c.trigger === "command" ? `/agent ${c.commandSlug ?? ""}` : `${c.channelId} · ${c.trigger === "all" ? "every message" : "@mention"}`;
  return a.channels.length > 1 ? `${one} +${a.channels.length - 1}` : one;
}

function Inner({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const { client } = useSession();
  const agents = useApiQuery(["agents", "list", orgId], () => wrap(() => client.agents.listAgents(orgId)));
  const slack = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const keys = useApiQuery(["agents", "keys", orgId], () => wrap(() => client.agents.listModelKeys(orgId)));
  const connectors = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));

  const setup = [
    { title: "Connect Slack", done: (slack.data ?? []).some((i) => i.status === "active"), desc: "Where your agents answer" },
    { title: "Choose a model", done: true, desc: (keys.data ?? []).length ? "Workers AI and your own keys" : "Workers AI is included" },
    { title: "Connect tools", done: (connectors.data ?? []).length > 0, desc: "GitHub, Linear or any MCP server" },
  ];
  const doneCount = setup.filter((s) => s.done).length;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Agents</h1>
          <p className="mt-1 text-[15px] text-muted-foreground">Each agent answers in Slack with its own instructions, model and tools.</p>
        </div>
        <Button asChild>
          <Link href={`/orgs/${orgSlug}/agents/new`}>
            <Plus className="h-4 w-4" /> New agent
          </Link>
        </Button>
      </div>

      {doneCount < 3 ? (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-5 p-5">
            <div className="min-w-[220px] flex-1">
              <h2 className="text-lg">Finish setting up</h2>
              <p className="text-sm text-muted-foreground">{doneCount} of 3 done — agents answer in Slack once a workspace is connected.</p>
            </div>
            <div className="grid flex-[2] grid-cols-1 gap-3 sm:grid-cols-3">
              {setup.map((s) => (
                <Link key={s.title} href={`/orgs/${orgSlug}/connections`} className="rounded-lg border p-3 transition-colors hover:border-primary">
                  <div className="flex items-center gap-2 text-sm font-bold">
                    <span className={s.done ? "inline-flex h-5 w-5 items-center justify-center rounded-full bg-success text-success-foreground" : "inline-block h-5 w-5 rounded-full border-2 border-input"}>
                      {s.done ? <Check className="h-3 w-3" /> : null}
                    </span>
                    {s.title}
                  </div>
                  <div className="mt-1 text-[13px] text-muted-foreground">{s.desc}</div>
                </Link>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {agents.loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {agents.error ? <p className="text-sm text-destructive">{agents.error.message}</p> : null}
      {agents.data && agents.data.length === 0 ? (
        <Card>
          <CardContent className="space-y-3 p-8 text-center">
            <h2 className="text-xl">Create your first agent</h2>
            <p className="text-muted-foreground">Start from a template — on-call copilot, support triage or docs Q&amp;A — and try it before anyone in Slack sees it.</p>
            <Button asChild>
              <Link href={`/orgs/${orgSlug}/agents/new`}>New agent</Link>
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {(agents.data ?? []).map((a) => (
          <Link key={a.id} href={`/orgs/${orgSlug}/agents/${a.id}`} className="block rounded-xl border bg-card p-5 shadow-sm transition-colors hover:border-primary">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[15px] font-black text-white" style={{ background: agentColor(a.id) }}>
                  {initials(a.name)}
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[17px] font-black">{a.name}</div>
                  <div className="truncate text-[13px] text-muted-foreground">{whereLabel(a)}</div>
                </div>
              </div>
              <Badge variant={a.status === "live" ? "success" : "warning"}>{a.status === "live" ? "Live" : "Draft"}</Badge>
            </div>
            {a.description ? <p className="mt-3 line-clamp-2 text-sm text-muted-foreground">{a.description}</p> : null}
            <div className="mt-4 flex flex-wrap gap-4 border-t pt-3 text-[13px]">
              <span>
                <strong>{a.runsThisWeek}</strong> <span className="text-muted-foreground">runs this week</span>
              </span>
              <span>
                <strong>{a.toolsGranted}</strong> <span className="text-muted-foreground">tools</span>
              </span>
              {a.status === "live" && a.hasUnpublishedChanges ? <span className="text-warning-foreground">Unpublished changes</span> : null}
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
