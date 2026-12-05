"use client";

import * as React from "react";
import type { AgentRun, RunStep } from "@saas/contracts/agents";
import { ChevronRight, Hand, PanelRightClose, RotateCcw, SendHorizontal, Sparkles, Wrench } from "lucide-react";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Button } from "@/components/ui/button";

type Message = { role: "user" | "assistant"; content: string };

/**
 * The test pane (CR-5, design §5): the playground, restyled. It chats with the
 * draft (same runtime, same policy, no Slack); each reply carries the run's
 * steps as expandable rows, and an ask-first step shows as an approval card.
 */
export function TestPane({
  orgId,
  projectId,
  className,
  onMinimize,
  focus = false,
}: {
  orgId: string;
  projectId: string;
  className?: string;
  /** CR-7: the docked pane folds back into the floating button. */
  onMinimize?: () => void;
  /** Focus the message box when this turns true (the pane just opened). */
  focus?: boolean;
}) {
  const { client } = useSession();
  const [turns, setTurns] = React.useState<{ message: Message; run?: AgentRun }[]>([]);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const end = React.useRef<HTMLDivElement>(null);
  const box = React.useRef<HTMLTextAreaElement>(null);

  React.useEffect(() => {
    if (focus) box.current?.focus();
  }, [focus]);

  React.useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [turns.length, busy]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    const next = [...turns, { message: { role: "user" as const, content: text } }];
    setTurns(next);
    setInput("");
    setBusy(true);
    setError(null);
    const r = await wrap(() => client.agents.playground(orgId, projectId, { messages: next.map((t) => t.message) }));
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setTurns([...next, { message: { role: "assistant", content: r.data.reply }, run: r.data.run }]);
  };

  return (
    <section aria-label="Test" className={cn("flex min-h-0 flex-col rounded-lg border bg-card", className)}>
      <header className="flex items-center gap-2 border-b px-4 py-3">
        <Sparkles className="h-4 w-4 text-primary" />
        <h2 className="text-sm font-semibold">Test the draft</h2>
        <span className="text-xs text-muted-foreground">Same runtime and policy, no Slack</span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          disabled={turns.length === 0 || busy}
          onClick={() => {
            setTurns([]);
            setError(null);
          }}
        >
          <RotateCcw /> Reset
        </Button>
        {onMinimize ? (
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Minimize the test pane" title="Minimize (T)" onClick={onMinimize}>
            <PanelRightClose />
          </Button>
        ) : null}
      </header>

      <div className="min-h-[280px] flex-1 space-y-3 overflow-y-auto p-4 text-sm scrollbar-thin">
        {turns.length === 0 ? (
          <p className="text-muted-foreground">Ask it something a teammate would ask in Slack. Save the draft first to test your latest edits.</p>
        ) : null}
        {turns.map((t, i) =>
          t.message.role === "user" ? (
            <div key={i} className="flex justify-end">
              <span className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-primary/10 px-3 py-2">{t.message.content}</span>
            </div>
          ) : (
            <div key={i} className="space-y-2">
              {t.run ? <StepList run={t.run} compact /> : null}
              <div className="max-w-[92%] whitespace-pre-wrap rounded-lg bg-muted px-3 py-2">{t.message.content}</div>
              {t.run ? <RunLine run={t.run} /> : null}
            </div>
          ),
        )}
        {busy ? <p className="text-muted-foreground">Thinking…</p> : null}
        {error ? <p className="text-destructive">{error}</p> : null}
        <div ref={end} />
      </div>

      <form
        className="flex items-end gap-2 border-t p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={box}
          aria-label="Message"
          value={input}
          rows={1}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="Ask something…"
          className="max-h-32 min-h-9 flex-1 resize-none rounded-md border border-input bg-card px-3 py-2 text-base outline-none sm:text-sm focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button type="submit" size="icon" aria-label="Send" disabled={busy || !input.trim()}>
          <SendHorizontal />
        </Button>
      </form>
    </section>
  );
}

function RunLine({ run }: { run: AgentRun }) {
  const parts = [run.model, `${run.tokensIn + run.tokensOut} tokens`, run.latencyMs !== null ? `${(run.latencyMs / 1000).toFixed(1)} s` : null].filter(Boolean);
  return <p className="text-xs text-muted-foreground">{parts.join(" · ")}</p>;
}

function stepText(io: unknown): string | null {
  if (io === null || io === undefined || io === "") return null;
  return typeof io === "string" ? io : JSON.stringify(io, null, 2);
}

/** A run's steps: tool calls and model calls as expandable rows, ask-first steps as an approval card. */
export function StepList({ run, compact = false }: { run: AgentRun | null; compact?: boolean }) {
  if (!run) return <p className="text-sm text-muted-foreground">No run yet.</p>;
  const steps = (run.steps ?? []).filter((s) => !compact || s.kind !== "llm");
  if (steps.length === 0 && !run.error) return compact ? null : <p className="text-sm text-muted-foreground">No steps recorded.</p>;
  return (
    <ol className="space-y-1.5 text-[13px]">
      {run.error ? <li className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-destructive">{run.error}</li> : null}
      {steps.map((s) => (s.kind === "approval" || s.policyDecision === "approve" ? <ApprovalCard key={s.seq} step={s} /> : <StepRow key={s.seq} step={s} />))}
    </ol>
  );
}

function StepRow({ step }: { step: RunStep }) {
  const [open, setOpen] = React.useState(false);
  const text = stepText(step.io);
  const denied = step.policyDecision === "deny";
  return (
    <li className="rounded-md border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={!text}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left disabled:cursor-default"
      >
        <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90", !text && "invisible")} />
        {step.kind === "tool" ? <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <Sparkles className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 flex-1 truncate">
          {step.kind === "tool" ? <span className="font-mono">{step.tool ?? "tool"}</span> : "Model call"}
        </span>
        {denied ? <span className="rounded-sm bg-destructive/10 px-1.5 text-xs text-destructive">Denied</span> : null}
        {step.policyDecision === "allow" && step.kind === "tool" ? <span className="rounded-sm bg-success/10 px-1.5 text-xs text-success">Allowed</span> : null}
        {step.durationMs !== null ? <span className="text-xs tabular-nums text-muted-foreground">{step.durationMs} ms</span> : null}
      </button>
      {open && text ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap border-t bg-muted px-3 py-2 text-xs text-muted-foreground">{text}</pre> : null}
    </li>
  );
}

function ApprovalCard({ step }: { step: RunStep }) {
  const text = stepText(step.io);
  return (
    <li className="space-y-1.5 rounded-md border border-ask/40 bg-ask/5 px-3 py-2">
      <div className="flex items-center gap-2 font-medium text-ask">
        <Hand className="h-3.5 w-3.5" /> Asks first: <span className="font-mono">{step.tool ?? "tool"}</span>
      </div>
      <p className="text-xs text-muted-foreground">In Slack this waits for someone to approve or deny it.</p>
      {text ? <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-card px-2 py-1 text-xs text-muted-foreground">{text}</pre> : null}
    </li>
  );
}
