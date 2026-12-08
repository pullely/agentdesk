"use client";

import * as React from "react";
import type { AgentRun } from "@saas/contracts/agents";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { RUN_STATUS_LABELS, formatMs, runDurationMs, runVersion, runWhere, toolCalls, waterfall } from "./model";
import { StepList } from "./test-pane";

const STATUS_TONE: Record<AgentRun["status"], string> = {
  completed: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  running: "bg-primary/15 text-primary",
  suspended: "bg-ask/15 text-ask",
  timed_out: "bg-destructive/15 text-destructive",
};

export function RunStatus({ status }: { status: AgentRun["status"] }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-sm px-1.5 py-0.5 text-xs font-medium", STATUS_TONE[status])}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {RUN_STATUS_LABELS[status]}
    </span>
  );
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * Runs (CR-6, design §5): every turn the agent answered, in Slack, the test
 * pane or over the API. A row opens the trace drawer. The list carries no
 * steps, asker or messages, so the table shows none (the data rule); the
 * drawer loads the run with its steps.
 */
export function RunsTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const runs = useApiQuery(["agents", "runs", orgId, projectId], () => wrap(() => client.agents.listRuns(orgId, projectId, { limit: 50 })));
  const versions = useApiQuery(["agents", "versions", orgId, projectId], () => wrap(() => client.agents.listVersions(orgId, projectId)));
  const [open, setOpen] = React.useState<string | null>(null);
  const list = runs.data ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-muted-foreground">The latest 50 runs: Slack, the test pane and MCP clients.</p>
        <Button variant="outline" size="sm" onClick={() => runs.reload()}>
          <RefreshCw /> Refresh
        </Button>
      </div>
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b bg-muted text-left text-xs text-muted-foreground">
              <th className="px-3 py-2.5 font-semibold">Status</th>
              <th className="px-3 py-2.5 font-semibold">Run</th>
              <th className="px-3 py-2.5 font-semibold">Where</th>
              <th className="hidden px-3 py-2.5 font-semibold md:table-cell">Version</th>
              <th className="hidden px-3 py-2.5 font-semibold lg:table-cell">Model</th>
              <th className="px-3 py-2.5 text-right font-semibold">Duration</th>
              <th className="hidden px-3 py-2.5 text-right font-semibold sm:table-cell">Tokens</th>
              <th className="px-3 py-2.5 text-right font-semibold">When</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              const v = runVersion(r, versions.data ?? []);
              return (
                <tr key={r.id} onClick={() => setOpen(r.id)} className="cursor-pointer border-b last:border-0 hover:bg-muted">
                  <td className="px-3 py-2.5">
                    <RunStatus status={r.status} />
                  </td>
                  <td className="px-3 py-2.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(r.id);
                      }}
                      className="font-mono text-[13px] text-primary hover:underline"
                    >
                      {r.id}
                    </button>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">{runWhere(r)}</td>
                  <td className="hidden px-3 py-2.5 text-muted-foreground md:table-cell">{v !== null ? `v${v}` : "–"}</td>
                  <td className="hidden max-w-[200px] truncate px-3 py-2.5 text-muted-foreground lg:table-cell">{r.model ?? "–"}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{formatMs(runDurationMs(r))}</td>
                  <td className="hidden px-3 py-2.5 text-right tabular-nums sm:table-cell">{(r.tokensIn + r.tokensOut).toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right text-muted-foreground">{when(r.startedAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {list.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {runs.loading ? "Loading…" : runs.error ? runs.error.message : "No runs yet. Try it in the test pane, or publish and ask it in Slack."}
          </p>
        ) : null}
      </div>
      <RunDrawer orgId={orgId} runId={open} versions={versions.data ?? []} onClose={() => setOpen(null)} />
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-base font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export function RunDrawer({ orgId, runId, versions, onClose }: { orgId: string; runId: string | null; versions: { id: string; version: number }[]; onClose: () => void }) {
  const { client } = useSession();
  const run = useApiQuery(["agents", "run", orgId, runId ?? ""], () => wrap(() => client.agents.getRun(orgId, runId!)), { enabled: !!runId });
  const r = run.data && run.data.id === runId ? run.data : null;
  const steps = r?.steps ?? [];
  const bars = waterfall(steps);
  const calls = toolCalls(steps);
  const v = r ? runVersion(r, versions) : null;

  return (
    <Sheet open={!!runId} onOpenChange={(o) => (o ? undefined : onClose())}>
      <SheetContent side="right" className="flex w-[560px] flex-col gap-0 bg-card p-0">
        <SheetHeader className="border-b px-5 py-4 pr-12">
          <SheetTitle className="font-mono text-sm">{runId}</SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-2 text-[13px]">
            {r ? (
              <>
                <RunStatus status={r.status} />
                <span>{runWhere(r)}</span>
                <span>· {when(r.startedAt)}</span>
                {v !== null ? <span>· v{v}</span> : null}
              </>
            ) : (
              <span>{run.error ? run.error.message : "Loading…"}</span>
            )}
          </SheetDescription>
        </SheetHeader>
        {r ? (
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 scrollbar-thin">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Figure label="Duration" value={formatMs(runDurationMs(r))} />
              <Figure label="Tokens in / out" value={`${r.tokensIn} / ${r.tokensOut}`} />
              <Figure label="Tool calls" value={String(calls.total)} />
              <Figure label="Denied" value={String(calls.denied)} />
            </div>
            {r.model ? <p className="text-[13px] text-muted-foreground">Model {r.model}</p> : null}

            <div>
              <h3 className="mb-2 text-sm font-semibold">Steps</h3>
              {steps.length ? (
                <ol className="space-y-1.5" aria-label="Step waterfall">
                  {steps.map((s, i) => (
                    <li key={s.seq} className="grid grid-cols-[140px_minmax(0,1fr)_64px] items-center gap-2 text-xs">
                      <span className="truncate">{s.kind === "llm" ? "Model call" : <span className="font-mono">{s.tool ?? s.kind}</span>}</span>
                      <span className="relative h-2.5 rounded-sm bg-muted">
                        <span
                          className={cn(
                            "absolute inset-y-0 rounded-sm",
                            s.kind === "llm" ? "bg-primary/70" : s.policyDecision === "deny" ? "bg-destructive" : s.kind === "approval" || s.policyDecision === "approve" ? "bg-ask" : "bg-success",
                          )}
                          style={{ left: `${bars[i]!.offset}%`, width: `${bars[i]!.width}%` }}
                        />
                      </span>
                      <span className="text-right tabular-nums text-muted-foreground">{formatMs(s.durationMs)}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">No steps recorded.</p>
              )}
              <p className="mt-1.5 text-xs text-muted-foreground">Steps in order, end to end. Bars are each step&apos;s share of the time.</p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-semibold">Policy and inputs</h3>
              <StepList run={r} />
            </div>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
