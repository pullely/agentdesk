"use client";

import type { AgentRun } from "@saas/contracts/agents";
import { cn } from "@/lib/cn";
import { agentColor, initials } from "../identity";
import { RUN_STATUS_LABELS, formatMs, runDurationMs, runWhere, timeAgo, type SectionId } from "./model";

const DOT: Record<AgentRun["status"], string> = {
  completed: "bg-success",
  failed: "bg-destructive",
  running: "bg-primary",
  suspended: "bg-ask",
};

/**
 * The summary column (CR-7): beside the form while the test pane is closed.
 * How the agent shows in Slack, each section at a glance (a row opens its
 * sub-tab), and the latest runs. Only what the API returns.
 */
export function SummaryColumn(props: {
  projectId: string;
  name: string;
  description: string;
  rows: { section: SectionId; label: string; value: string }[];
  runs: AgentRun[] | null | undefined;
  runsLoading: boolean;
  liveVersion: number | null;
  onSection: (s: SectionId) => void;
  onAllRuns: () => void;
  className?: string;
}) {
  const latest = (props.runs ?? []).slice(0, 3);
  const total = props.runs ? (props.runs.length >= 50 ? "50+" : String(props.runs.length)) : null;
  return (
    <aside aria-label="Summary" className={cn("space-y-3", props.className)}>
      <Card title="In Slack" note="how people see it">
        <div className="flex gap-3 px-4 py-3.5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md text-sm font-semibold text-white" style={{ background: agentColor(props.projectId) }}>
            {initials(props.name)}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm">
              <b className="font-bold">{props.name || "New agent"}</b>
              <span className="ml-1.5 rounded-sm bg-accent px-1 py-px align-[1px] text-[10px] font-semibold text-muted-foreground">APP</span>
            </p>
            <p className={cn("mt-0.5 line-clamp-2 text-[13px] text-muted-foreground", !props.description && "italic")}>{props.description || "No description yet"}</p>
          </div>
        </div>
      </Card>

      <Card title="At a glance">
        <div className="divide-y">
          {props.rows.map((r) => (
            <button
              key={r.section}
              type="button"
              onClick={() => props.onSection(r.section)}
              className="grid w-full grid-cols-[96px_minmax(0,1fr)] items-baseline gap-2 px-4 py-2.5 text-left text-[13px] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            >
              <span className="text-muted-foreground">{r.label}</span>
              <span className="truncate">{r.value}</span>
            </button>
          ))}
        </div>
      </Card>

      <Card title="Latest runs" note={props.liveVersion !== null ? `v${props.liveVersion} live` : undefined}>
        {latest.length ? (
          <ul className="divide-y">
            {latest.map((r) => (
              <li key={r.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 px-4 py-2.5 text-[13px]">
                <span className={cn("h-2 w-2 rounded-full", DOT[r.status])} title={RUN_STATUS_LABELS[r.status]} aria-label={RUN_STATUS_LABELS[r.status]} />
                <span className="truncate">{runWhere(r)}</span>
                <span className="whitespace-nowrap text-xs text-muted-foreground">
                  {formatMs(runDurationMs(r))} · {timeAgo(r.startedAt)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-[13px] text-muted-foreground">{props.runsLoading ? "Loading…" : "No runs yet. Try it in the test pane."}</p>
        )}
        {latest.length ? (
          <button type="button" onClick={props.onAllRuns} className="w-full border-t px-4 py-2.5 text-left text-[13px] text-primary hover:bg-accent">
            View all {total} runs
          </button>
        ) : null}
      </Card>
    </aside>
  );
}

function Card({ title, note, children }: { title: string; note?: string | undefined; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card">
      <h3 className="flex items-center border-b px-4 py-2.5 text-[13px] font-semibold">
        {title}
        {note ? <span className="ml-auto text-xs font-normal text-muted-foreground">{note}</span> : null}
      </h3>
      {children}
    </section>
  );
}
