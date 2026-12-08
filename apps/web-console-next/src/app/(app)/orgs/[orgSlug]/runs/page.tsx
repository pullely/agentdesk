"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import type { AgentRun } from "@saas/contracts/agents";
import { OrgScope } from "@/components/shell/org-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";

// agentdesk (AD-16) — every answer the org's agents gave, newest first, and
// any one run's steps with the policy decision behind each.

export default function RunsPage() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Inner orgId={org.id} />}</OrgScope>;
}

const RESULT: Record<string, { label: string; variant: "success" | "destructive" | "warning" | "secondary" }> = {
  completed: { label: "Answered", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  suspended: { label: "Waiting for approval", variant: "warning" },
  running: { label: "Running", variant: "secondary" },
  timed_out: { label: "Timed out", variant: "destructive" },
};

function Inner({ orgId }: { orgId: string }) {
  const { client } = useSession();
  const runs = useApiQuery(["agents", "org-runs", orgId], () => wrap(() => client.agents.listOrgRuns(orgId, { limit: 100 })));
  const [open, setOpen] = React.useState<(AgentRun & { agentName?: string }) | null>(null);

  const pick = async (r: AgentRun & { agentName: string }) => {
    const full = await wrap(() => client.agents.getRun(orgId, r.id));
    if (full.ok) setOpen({ ...full.data, agentName: r.agentName });
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <div>
        <h1 className="text-3xl font-black tracking-tight">Runs</h1>
        <p className="mt-1 text-[15px] text-muted-foreground">Every answer your agents gave, with each step and the policy decision behind it.</p>
      </div>
      <div className="flex flex-wrap items-start gap-5">
        <Card className="min-w-0 flex-[3_1_560px] overflow-x-auto">
          <CardContent className="p-0">
            <div className="grid min-w-[640px] grid-cols-[150px_minmax(0,1fr)_110px_90px_150px] gap-3 border-b px-4 py-2 text-xs font-bold text-muted-foreground">
              <span>When</span>
              <span>Agent</span>
              <span>Where</span>
              <span>Tokens</span>
              <span>Result</span>
            </div>
            {(runs.data ?? []).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => void pick(r)}
                className={`grid w-full min-w-[640px] grid-cols-[150px_minmax(0,1fr)_110px_90px_150px] items-center gap-3 border-b px-4 py-3 text-left text-sm hover:bg-muted ${open?.id === r.id ? "bg-primary/5" : ""}`}
              >
                <span className="text-[13px] text-muted-foreground">{new Date(r.startedAt).toLocaleString()}</span>
                <span className="truncate font-bold">{r.agentName}</span>
                <span className="text-[13px] text-muted-foreground">{r.source === "playground" ? "Test chat" : r.source === "slack" ? "Slack" : r.source === "job" ? "Job" : r.source}</span>
                <span className="text-[13px] text-muted-foreground">
                  {r.tokensIn}/{r.tokensOut}
                </span>
                <span>
                  <Badge variant={(RESULT[r.status] ?? RESULT.running!).variant}>{(RESULT[r.status] ?? RESULT.running!).label}</Badge>
                </span>
              </button>
            ))}
            {runs.loading ? <p className="p-4 text-sm text-muted-foreground">Loading…</p> : null}
            {runs.error ? <p className="p-4 text-sm text-destructive">{runs.error.message}</p> : null}
            {runs.data && runs.data.length === 0 ? <p className="p-4 text-sm text-muted-foreground">No runs yet — try an agent in its test chat.</p> : null}
          </CardContent>
          <div className="p-3">
            <Button variant="outline" size="sm" onClick={() => runs.reload()}>Refresh</Button>
          </div>
        </Card>
        <Card className="min-w-0 flex-[2_1_340px]">
          <CardContent className="space-y-2 p-5">
            <h2 className="text-base">{open ? open.agentName : "Step trace"}</h2>
            <p className="text-[13px] text-muted-foreground">
              {open ? `${open.model ?? ""} · ${open.latencyMs ?? 0} ms · ${open.error ?? (RESULT[open.status] ?? RESULT.running!).label}` : "Pick a run to see what happened."}
            </p>
            <ol className="space-y-2">
              {(open?.steps ?? []).map((s) => (
                <li key={s.seq} className="rounded-md border p-2 text-xs">
                  <span className="font-bold">{s.kind}</span>
                  {s.tool ? <span className="font-mono"> {s.tool}</span> : null}
                  {s.policyDecision ? (
                    <Badge className="ml-1" variant={s.policyDecision === "allow" ? "success" : s.policyDecision === "approve" ? "warning" : "destructive"}>
                      {s.policyDecision === "approve" ? "ask first" : s.policyDecision}
                    </Badge>
                  ) : null}
                  {s.durationMs !== null ? <span className="text-muted-foreground"> · {s.durationMs} ms</span> : null}
                  {s.io ? <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-muted-foreground">{typeof s.io === "string" ? s.io : JSON.stringify(s.io)}</pre> : null}
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
