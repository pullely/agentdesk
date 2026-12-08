"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import type { Job, JobFire, JobPreview } from "@saas/contracts/jobs";
import { Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useApiQuery } from "@/lib/query";
import { useSession } from "@/lib/session";
import {
  CRON_PRESETS,
  apiErrorLine,
  checkSecretName,
  countLine,
  describeCron,
  emptyForm,
  fireRow,
  formFromJob,
  jobControls,
  jobRow,
  previewView,
  requestFromForm,
  runBody,
  secretFields,
  type FireRowView,
  type JobForm,
  type JobListRow,
  type PreviewView,
  type SecretField,
  type Tone,
} from "./jobs-model";
import { RunDrawer } from "./runs";

// agentdesk-agent-jobs JB-6 — the Jobs tab (design §10): the agent's jobs
// with their next fire in the job's zone and last outcome; an editor with
// the schedule (a cron helper and the next five times, from the server's
// preview), the request, write-only secrets and the policy; Test renders
// the request without sending it; Run now takes params and a dry run; the
// history shows each fire with its outcome, captured links and the
// response excerpt. A viewer sees the list, outcomes and history; the API
// gives a viewer no bodies, responses or secret details, and this tab
// shows no controls to one.

const TONE: Record<Tone, string> = {
  success: "bg-success/15 text-success",
  danger: "bg-destructive/15 text-destructive",
  info: "bg-primary/15 text-primary",
  ask: "bg-ask/15 text-ask",
  muted: "bg-accent text-muted-foreground",
};

export function OutcomePill({ label, tone }: { label: string; tone: Tone }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-sm px-1.5 py-0.5 text-xs font-medium", TONE[tone])}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";
const areaClass = "w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs";

export function JobsTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const overview = useApiQuery(["agents", "jobs", orgId, projectId], () => wrap(() => client.jobs.overview(orgId, projectId)));
  // ?job=job_… opens one job (a fire's console link lands here).
  const asked = useSearchParams()?.get("job") ?? null;
  const [selected, setSelected] = React.useState<string | null>(asked);
  const [creating, setCreating] = React.useState(false);

  const jobs = overview.data?.jobs ?? [];
  const canWrite = overview.data?.canWrite ?? false;
  const controls = jobControls(canWrite);
  const current = jobs.find((j) => j.id === selected) ?? null;
  React.useEffect(() => {
    if (!selected && !creating && jobs.length) setSelected(jobs[0]!.id);
  }, [selected, creating, jobs]);

  const toggle = async (j: Job, on: boolean) => {
    const r = await wrap(() => (on ? client.jobs.resume(orgId, projectId, j.id) : client.jobs.pause(orgId, projectId, j.id)));
    if (!r.ok) return toast({ kind: "error", title: on ? "Not resumed" : "Not paused", description: r.error.message });
    overview.reload();
  };

  return (
    <div className="grid gap-4 md:grid-cols-[300px_minmax(0,1fr)]">
      <Card className="self-start">
        <CardHeader>
          <CardTitle>Jobs</CardTitle>
          <CardDescription>{overview.data ? countLine(jobs, overview.data.limits) : overview.loading ? "Loading…" : overview.error?.message}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <JobsListView
            rows={jobs.map(jobRow)}
            selected={creating ? null : selected}
            canToggle={controls.toggle}
            onSelect={(id) => {
              setCreating(false);
              setSelected(id);
            }}
            onToggle={(id, on) => {
              const j = jobs.find((x) => x.id === id);
              if (j) void toggle(j, on);
            }}
          />
          {controls.create ? (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => {
                setCreating(true);
                setSelected(null);
              }}
            >
              <Plus /> New job
            </Button>
          ) : null}
        </CardContent>
      </Card>
      <div className="min-w-0 space-y-4">
        {creating ? (
          <JobEditor
            key="new"
            orgId={orgId}
            projectId={projectId}
            job={null}
            canWrite={canWrite}
            onSaved={(j) => {
              setCreating(false);
              setSelected(j.id);
              overview.reload();
            }}
          />
        ) : current ? (
          <>
            <JobEditor key={`${current.id}:${current.specVersion}`} orgId={orgId} projectId={projectId} job={current} canWrite={canWrite} onSaved={() => overview.reload()} onReload={() => overview.reload()} onDeleted={() => {
              setSelected(null);
              overview.reload();
            }} />
            <FireHistory orgId={orgId} projectId={projectId} job={current} />
          </>
        ) : overview.data ? (
          <Card>
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              {canWrite ? "No jobs yet. A job calls a URL on a schedule: a daily digest, a weekday standup, a sync every hour." : "This agent has no jobs."}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

/** The list: name, when, next fire (job's zone), last outcome, and the on/off switch. */
export function JobsListView({
  rows,
  selected,
  canToggle,
  onSelect,
  onToggle,
}: {
  rows: JobListRow[];
  selected: string | null;
  canToggle: boolean;
  onSelect: (id: string) => void;
  onToggle: (id: string, on: boolean) => void;
}) {
  if (!rows.length) return null;
  return (
    <ul className="space-y-1" aria-label="Jobs">
      {rows.map((r) => (
        <li key={r.id}>
          <div className={cn("flex items-start gap-2 rounded-md px-2 py-2", selected === r.id ? "bg-accent" : "hover:bg-accent/60")}>
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(r.id)}>
              <div className="truncate font-medium">{r.name}</div>
              <div className="truncate text-xs text-muted-foreground">{r.when}</div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>Next: {r.next}</span>
                {r.last ? <OutcomePill label={r.last.label} tone={r.last.tone} /> : null}
                {r.pausedWhy ? <span className="text-warning-foreground">{r.pausedWhy}</span> : null}
              </div>
            </button>
            {canToggle ? (
              <Switch checked={r.state === "on"} onCheckedChange={(on) => onToggle(r.id, on)} aria-label={`${r.name} ${r.state === "on" ? "on" : "off"}`} />
            ) : (
              <Badge variant={r.state === "on" ? "success" : "secondary"}>{r.state === "on" ? "On" : r.state === "paused" ? "Paused" : "Off"}</Badge>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The agent action (JB-12, design §3.3): the prompt template, where the run
 * posts (a channel, or silent), the thread mode, where the final reply is
 * written, and the run's limits. The run is unattended: an ask-first tool
 * posts an approval card that anyone in the channel may decide.
 */
function AgentActionFields({
  form,
  set,
  readOnly,
  canWrite,
  fieldError,
}: {
  form: JobForm;
  set: <K extends keyof JobForm>(k: K, v: JobForm[K]) => void;
  readOnly: boolean;
  canWrite: boolean;
  fieldError: (f: string) => string | null;
}) {
  return (
    <section className="space-y-2">
      <h3 className="font-medium">Agent run</h3>
      {canWrite ? (
        <label className="block text-xs text-muted-foreground">
          Prompt. {"{{fire.date}}"}, {"{{fire.weekday}}"}, {"{{params.x}}"}, {"{{fire.events}}"} …
          <textarea
            aria-label="Prompt"
            className={cn(areaClass, "mt-1")}
            rows={6}
            value={form.prompt}
            onChange={(e) => set("prompt", e.target.value)}
            placeholder="Summarise yesterday's threads in this channel as a short digest."
          />
        </label>
      ) : (
        <p className="text-xs text-muted-foreground">The prompt is shown to people who can edit this agent.</p>
      )}
      <FieldError message={fieldError("prompt") ?? fieldError("action")} />
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-muted-foreground">
          Channel (empty: a silent run)
          <Input aria-label="Channel" value={form.channel} disabled={readOnly} onChange={(e) => set("channel", e.target.value)} placeholder="C0123ABCD" />
        </label>
        <label className="text-xs text-muted-foreground">
          Thread
          <select
            aria-label="Thread"
            className={cn(selectClass, "w-full")}
            value={form.thread}
            disabled={readOnly || !form.channel.trim()}
            onChange={(e) => set("thread", e.target.value as JobForm["thread"])}
          >
            <option value="new">A new thread each run</option>
            <option value="per_job">One thread per month</option>
          </select>
        </label>
      </div>
      <FieldError message={fieldError("channel")} />
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-muted-foreground">
          Write the reply to store (optional)
          <Input aria-label="Output store" value={form.outputStore} disabled={readOnly} onChange={(e) => set("outputStore", e.target.value)} placeholder="notes" />
        </label>
        <label className="text-xs text-muted-foreground">
          Key
          <Input aria-label="Output key" value={form.outputKey} disabled={readOnly} onChange={(e) => set("outputKey", e.target.value)} placeholder="digests/{{fire.date}}" />
        </label>
      </div>
      <FieldError message={fieldError("outputStore") ?? fieldError("outputKey")} />
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-xs text-muted-foreground">
          Max steps (empty: the agent&apos;s)
          <Input aria-label="Max steps" value={form.maxSteps} disabled={readOnly} onChange={(e) => set("maxSteps", e.target.value)} />
        </label>
        <label className="text-xs text-muted-foreground">
          Max minutes (1–30)
          <Input aria-label="Max minutes" value={form.maxMinutes} disabled={readOnly} onChange={(e) => set("maxMinutes", e.target.value)} />
        </label>
        <label className="text-xs text-muted-foreground">
          Approval waits (minutes)
          <Input aria-label="Approval timeout" value={form.approvalTimeoutMinutes} disabled={readOnly} onChange={(e) => set("approvalTimeoutMinutes", e.target.value)} />
        </label>
      </div>
      <FieldError message={fieldError("maxSteps") ?? fieldError("maxMinutes") ?? fieldError("approvalTimeoutMinutes")} />
      <p className="text-xs text-muted-foreground">
        The run is unattended. A tool that asks first posts an approval card that anyone in the channel may decide; unanswered, it is denied.
      </p>
    </section>
  );
}

function JobEditor({
  orgId,
  projectId,
  job,
  canWrite,
  onSaved,
  onDeleted,
  onReload = () => undefined,
}: {
  orgId: string;
  projectId: string;
  job: Job | null;
  canWrite: boolean;
  onSaved: (j: Job) => void;
  onDeleted?: () => void;
  onReload?: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const [form, setForm] = React.useState<JobForm>(() => (job ? formFromJob(job) : emptyForm()));
  const [error, setError] = React.useState<{ field: string | null; message: string } | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [preview, setPreview] = React.useState<PreviewView | null>(null);
  const [previewError, setPreviewError] = React.useState<string | null>(null);
  const [runOpen, setRunOpen] = React.useState(false);
  const set = <K extends keyof JobForm>(k: K, v: JobForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const readOnly = !canWrite;

  // The next five times follow the schedule as it is typed (the server's preview of the unsaved spec).
  const scheduleKey = JSON.stringify([form.tz, form.schedule.map((s) => [s.expr, s.label])]);
  React.useEffect(() => {
    if (readOnly && job) {
      void test();
      return;
    }
    const t = setTimeout(() => void test(true), 400);
    return () => clearTimeout(t);
  }, [scheduleKey]);

  /** Test: the next five times and the request a sample fire would send. Nothing is sent. */
  async function test(quiet = false) {
    let r;
    if (readOnly && job) {
      r = await wrap(() => client.jobs.preview(orgId, projectId, job.id));
    } else {
      const req = requestFromForm(form);
      if (!req.ok) {
        if (!quiet) setError({ field: req.field, message: req.message });
        return;
      }
      r = await wrap(() => client.jobs.previewSpec(orgId, projectId, req.request));
    }
    if (!r.ok) {
      setPreview(null);
      setPreviewError(apiErrorLine(r.error).message);
      return;
    }
    setPreviewError(null);
    setPreview(previewView(r.data as JobPreview));
  }

  const save = async () => {
    const req = requestFromForm(form);
    if (!req.ok) return setError({ field: req.field, message: req.message });
    setSaving(true);
    const r = job
      ? await wrap(() => client.jobs.update(orgId, projectId, job.id, req.request, { ifVersion: job.specVersion }))
      : await wrap(() => client.jobs.create(orgId, projectId, req.request));
    setSaving(false);
    if (!r.ok) return setError(apiErrorLine(r.error));
    setError(null);
    toast({ kind: "success", title: job ? "Job saved" : "Job created" });
    onSaved(r.data);
  };

  const remove = async () => {
    if (!job) return;
    const r = await wrap(() => client.jobs.delete(orgId, projectId, job.id, { ifVersion: job.specVersion }));
    if (!r.ok) return setError(apiErrorLine(r.error));
    toast({ kind: "success", title: "Job deleted" });
    onDeleted?.();
  };

  const fieldError = (f: string) => (error && error.field && (error.field === f || error.field.startsWith(`${f}.`)) ? error.message : null);

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
        <div className="min-w-0">
          <CardTitle>{job ? job.name : "New job"}</CardTitle>
          <CardDescription>{job ? `Version ${job.specVersion} · ${form.tz}` : "Calls a URL on a schedule."}</CardDescription>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" onClick={() => void test()}>
            Test
          </Button>
          {job && canWrite ? (
            <Button variant="outline" size="sm" onClick={() => setRunOpen((o) => !o)}>
              <Play /> Run now
            </Button>
          ) : null}
          {canWrite ? (
            <Button size="sm" onClick={() => void save()} loading={saving}>
              {job ? "Save" : "Create"}
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {error && !error.field ? <p className="rounded-md bg-destructive/10 px-3 py-2 text-destructive">{error.message}</p> : null}
        {runOpen && job ? <RunNow orgId={orgId} projectId={projectId} job={job} onDone={() => setRunOpen(false)} /> : null}

        <section className="space-y-2">
          <h3 className="font-medium">Name and zone</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            <Input aria-label="Name" value={form.name} disabled={readOnly || Boolean(job)} onChange={(e) => set("name", e.target.value)} placeholder="daily-digest" />
            <Input aria-label="Time zone" value={form.tz} disabled={readOnly} onChange={(e) => set("tz", e.target.value)} placeholder="Asia/Kolkata" />
          </div>
          <FieldError message={fieldError("name") ?? fieldError("tz")} />
        </section>

        <section className="space-y-2">
          <h3 className="font-medium">Schedule</h3>
          {form.schedule.map((row, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px_auto]">
              <div>
                <Input
                  aria-label={`Cron entry ${i + 1}`}
                  className="font-mono"
                  value={row.expr}
                  disabled={readOnly}
                  onChange={(e) => set("schedule", form.schedule.map((r, j) => (j === i ? { ...r, expr: e.target.value } : r)))}
                />
                <p className="mt-1 text-xs text-muted-foreground">{describeCron(row.expr)}</p>
              </div>
              <Input aria-label={`Label ${i + 1}`} value={row.label} disabled={readOnly} placeholder="label" onChange={(e) => set("schedule", form.schedule.map((r, j) => (j === i ? { ...r, label: e.target.value } : r)))} />
              {!readOnly ? (
                <Button variant="ghost" size="sm" aria-label={`Remove entry ${i + 1}`} onClick={() => set("schedule", form.schedule.filter((_, j) => j !== i))}>
                  <Trash2 />
                </Button>
              ) : null}
            </div>
          ))}
          <FieldError message={fieldError("schedule") ?? fieldError("triggers")} />
          {!readOnly ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => set("schedule", [...form.schedule, { expr: "0 9 * * *", label: "" }])}>
                <Plus /> Entry
              </Button>
              <select
                aria-label="Cron helper"
                className={selectClass}
                value=""
                onChange={(e) => {
                  if (!e.target.value) return;
                  set("schedule", [...form.schedule.filter((r) => r.expr.trim()), { expr: e.target.value, label: "" }]);
                }}
              >
                <option value="">Add a common schedule…</option>
                {CRON_PRESETS.map((p) => (
                  <option key={p.expr} value={p.expr}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {form.keptTriggers?.length ? (
            <p className="text-xs text-muted-foreground">
              Also fires on {[...new Set(form.keptTriggers.map((t) => t.kind))].join(", ")}, set through the API or MCP. Saving here keeps{" "}
              {form.keptTriggers.length === 1 ? "it as it is" : "them as they are"}.
            </p>
          ) : null}
          <PreviewPanel preview={preview} error={previewError} />
        </section>

        {form.keptAction ? (
          <section className="space-y-2">
            <h3 className="font-medium">Action</h3>
            <p className="text-sm text-muted-foreground">
              This job&apos;s action is <code>{form.keptAction.kind}</code>, set through the API or MCP. This editor changes the schedule and the policy; saving keeps
              the action as it is.
            </p>
          </section>
        ) : (
        <>
        <section className="space-y-2">
          <h3 className="font-medium">Action</h3>
          <select aria-label="Action" className={selectClass} value={form.actionKind} disabled={readOnly} onChange={(e) => set("actionKind", e.target.value as JobForm["actionKind"])}>
            <option value="http">Call a URL</option>
            <option value="agent">Run the agent</option>
          </select>
        </section>
        {form.actionKind === "agent" ? (
          <AgentActionFields form={form} set={set} readOnly={readOnly} canWrite={canWrite} fieldError={fieldError} />
        ) : (
        <section className="space-y-2">
          <h3 className="font-medium">Request</h3>
          <div className="grid gap-2 sm:grid-cols-[110px_minmax(0,1fr)]">
            <select aria-label="Method" className={selectClass} value={form.method} disabled={readOnly} onChange={(e) => set("method", e.target.value as JobForm["method"])}>
              {(["POST", "PUT", "PATCH", "GET", "DELETE"] as const).map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
            <Input aria-label="URL" value={form.url} disabled={readOnly} onChange={(e) => set("url", e.target.value)} />
          </div>
          <FieldError message={fieldError("url") ?? fieldError("action")} />
          {canWrite ? (
            <>
              <label className="block text-xs text-muted-foreground">
                Headers, one per line. Use {"{{secret.NAME}}"} for a secret.
                <textarea aria-label="Headers" className={cn(areaClass, "mt-1")} rows={3} value={form.headers} onChange={(e) => set("headers", e.target.value)} placeholder="Authorization: Bearer {{secret.API_TOKEN}}" />
              </label>
              <FieldError message={fieldError("headers")} />
              {form.method !== "GET" ? (
                <label className="block text-xs text-muted-foreground">
                  Body ({form.contentType}). {"{{fire.local}}"}, {"{{json fire.labels}}"}, {"{{params.x}}"} …
                  <textarea aria-label="Body" className={cn(areaClass, "mt-1")} rows={5} value={form.body} onChange={(e) => set("body", e.target.value)} />
                </label>
              ) : null}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Headers and body are shown to people who can edit this agent.</p>
          )}
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="text-xs text-muted-foreground">
              Timeout (s)
              <Input aria-label="Timeout" value={form.timeoutSeconds} disabled={readOnly} onChange={(e) => set("timeoutSeconds", e.target.value)} />
            </label>
            <label className="text-xs text-muted-foreground">
              Success codes
              <Input aria-label="Success codes" value={form.success} disabled={readOnly} onChange={(e) => set("success", e.target.value)} />
            </label>
            <label className="flex items-end gap-2 pb-2 text-xs text-muted-foreground">
              <Switch checked={form.sign} disabled={readOnly} onCheckedChange={(v) => set("sign", v)} aria-label="Sign the body" /> Sign (SIGNING_SECRET)
            </label>
          </div>
          <FieldError message={fieldError("timeoutSeconds") ?? fieldError("success") ?? fieldError("capture")} />
        </section>
        )}
        </>
        )}

        {job ? (
          <section className="space-y-2">
            <h3 className="font-medium">Secrets</h3>
            <SecretsEditor orgId={orgId} projectId={projectId} job={job} fields={secretFields(job, form.headers, form.sign, canWrite)} canWrite={canWrite} onChanged={onReload} />
          </section>
        ) : canWrite ? (
          <p className="text-xs text-muted-foreground">Secrets are set after the job is created.</p>
        ) : null}

        <section className="space-y-2">
          <h3 className="font-medium">Policy</h3>
          <div className="grid gap-2 sm:grid-cols-3">
            <label className="text-xs text-muted-foreground">
              While a run is in flight
              <select aria-label="Overlap" className={cn(selectClass, "w-full")} value={form.overlap} disabled={readOnly} onChange={(e) => set("overlap", e.target.value as JobForm["overlap"])}>
                <option value="skip">Skip the new fire</option>
                <option value="queue">Queue one</option>
                <option value="allow">Run anyway</option>
              </select>
            </label>
            <label className="text-xs text-muted-foreground">
              Retries (0–5)
              <Input aria-label="Retries" value={form.retries} disabled={readOnly} onChange={(e) => set("retries", e.target.value)} />
            </label>
            <label className="text-xs text-muted-foreground">
              Missed while down
              <select aria-label="Catch-up" className={cn(selectClass, "w-full")} value={form.catchUp} disabled={readOnly} onChange={(e) => set("catchUp", e.target.value as JobForm["catchUp"])}>
                <option value="latest">Fire the latest once</option>
                <option value="none">Skip them</option>
                <option value="all">Fire up to three</option>
              </select>
            </label>
          </div>
          <FieldError message={fieldError("retries") ?? fieldError("backoffSeconds") ?? fieldError("policy") ?? fieldError("params")} />
        </section>

        {job && canWrite ? (
          <div className="flex justify-end">
            <Button variant="ghost" size="sm" className="text-destructive" onClick={() => void remove()}>
              <Trash2 /> Delete job
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function FieldError({ message }: { message: string | null | undefined }) {
  return message ? <p className="text-xs text-destructive">{message}</p> : null;
}

/** Test's result: the next five times in the job's zone, and the request (secrets as ‹secret NAME›). */
export function PreviewPanel({ preview, error }: { preview: PreviewView | null; error: string | null }) {
  if (error) return <p className="text-xs text-destructive">{error}</p>;
  if (!preview) return null;
  return (
    <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs" aria-label="Preview">
      <div>
        <div className="mb-1 font-medium">Next five times</div>
        {preview.next.length ? (
          <ol className="space-y-0.5">
            {preview.next.map((n, i) => (
              <li key={i} className="font-mono">
                {n.local}
                {n.labels ? <span className="ml-2 text-muted-foreground">{n.labels}</span> : null}
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-muted-foreground">No scheduled times.</p>
        )}
      </div>
      {preview.request ? (
        <div>
          <div className="mb-1 font-medium">A sample fire sends (nothing was sent)</div>
          <pre className="whitespace-pre-wrap break-all font-mono">{[preview.request.line, ...preview.request.headers, ...(preview.request.body ? ["", preview.request.body] : [])].join("\n")}</pre>
        </div>
      ) : null}
      {preview.error ? <p className="text-destructive">{preview.error}</p> : null}
    </div>
  );
}

/** Secrets: names and whether set; a value can be typed (replacing it) or cleared, never read. */
export function SecretFieldsView({
  fields,
  canWrite,
  onSet,
  onRemove,
}: {
  fields: SecretField[];
  canWrite: boolean;
  onSet?: (name: string, value: string) => void;
  onRemove?: (name: string) => void;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  if (!fields.length) return <p className="text-xs text-muted-foreground">No secrets. Use {"{{secret.NAME}}"} in a header to add one.</p>;
  return (
    <ul className="space-y-2" aria-label="Secrets">
      {fields.map((f) => (
        <li key={f.name} className="grid items-center gap-2 sm:grid-cols-[180px_minmax(0,1fr)_auto]">
          <div>
            <div className="font-mono text-xs">{f.name}</div>
            <div className="text-xs text-muted-foreground">{f.set ? (f.detail ?? "set") : f.used ? "not set: fires will fail" : "not used"}</div>
          </div>
          {canWrite ? (
            <>
              <Input
                type="password"
                autoComplete="new-password"
                aria-label={`${f.name} value`}
                placeholder={f.set ? "•••••••• (type to replace)" : "value"}
                value={values[f.name] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              />
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!values[f.name]}
                  onClick={() => {
                    onSet?.(f.name, values[f.name]!);
                    setValues((v) => ({ ...v, [f.name]: "" }));
                  }}
                >
                  {f.set ? "Replace" : "Set"}
                </Button>
                {f.set ? (
                  <Button size="sm" variant="ghost" aria-label={`Remove ${f.name}`} onClick={() => onRemove?.(f.name)}>
                    <Trash2 />
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function SecretsEditor({ orgId, projectId, job, fields, canWrite, onChanged }: { orgId: string; projectId: string; job: Job; fields: SecretField[]; canWrite: boolean; onChanged: () => void }) {
  const { client } = useSession();
  const { toast } = useToast();
  const [extra, setExtra] = React.useState("");
  // Names typed here before a value is set; once set they come back from the API.
  const [added, setAdded] = React.useState<string[]>([]);
  const shown = [...fields, ...added.filter((n) => !fields.some((f) => f.name === n)).map((name) => ({ name, set: false, detail: null, used: false }))];
  return (
    <div className="space-y-2">
      <SecretFieldsView
        fields={shown}
        canWrite={canWrite}
        onSet={async (name, value) => {
          const r = await wrap(() => client.jobs.setSecret(orgId, projectId, job.id, name, value));
          if (!r.ok) return toast({ kind: "error", title: "Secret not set", description: r.error.message });
          toast({ kind: "success", title: `${name} set` });
          onChanged();
        }}
        onRemove={async (name) => {
          const r = await wrap(() => client.jobs.removeSecret(orgId, projectId, job.id, name));
          if (!r.ok) return toast({ kind: "error", title: "Secret not removed", description: r.error.message });
          toast({ kind: "success", title: `${name} removed` });
          setAdded((a) => a.filter((n) => n !== name));
          onChanged();
        }}
      />
      {canWrite ? (
        <div className="flex gap-2">
          <Input aria-label="New secret name" className="max-w-[220px] font-mono text-xs" placeholder="NEW_SECRET" value={extra} onChange={(e) => setExtra(e.target.value.toUpperCase())} />
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const why = checkSecretName(extra);
              if (why) return toast({ kind: "error", title: "Not a secret name", description: why });
              setAdded((a) => (a.includes(extra) ? a : [...a, extra]));
              setExtra("");
            }}
          >
            Add
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function RunNow({ orgId, projectId, job, onDone }: { orgId: string; projectId: string; job: Job; onDone: () => void }) {
  const { client } = useSession();
  const { toast } = useToast();
  const [params, setParams] = React.useState("{}");
  const [dryRun, setDryRun] = React.useState(job.spec.policy.dry_run);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<string | null>(null);
  const go = async () => {
    const b = runBody(params, dryRun);
    if (!b.ok) return toast({ kind: "error", title: "Not run", description: b.message });
    setBusy(true);
    const r = await wrap(() => client.jobs.run(orgId, projectId, job.id, b.body));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "Not run", description: apiErrorLine(r.error).message });
    const f = r.data.fire;
    setResult(f ? `${f.outcome}${f.error ? `: ${f.error}` : ""}` : "nothing ran");
  };
  return (
    <div className="space-y-2 rounded-md border p-3" aria-label="Run now">
      <label className="block text-xs text-muted-foreground">
        Params for this run (JSON, merged over the job&apos;s)
        <textarea aria-label="Run params" className={cn(areaClass, "mt-1")} rows={3} value={params} onChange={(e) => setParams(e.target.value)} />
      </label>
      <label className="flex items-center gap-2 text-xs">
        <Switch checked={dryRun} onCheckedChange={setDryRun} aria-label="Dry run" /> Dry run: record the fire, send nothing
      </label>
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => void go()} loading={busy}>
          <Play /> Run
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Close
        </Button>
        {result ? <span className="text-xs text-muted-foreground">Result: {result} (see the history)</span> : null}
      </div>
    </div>
  );
}

function FireHistory({ orgId, projectId, job }: { orgId: string; projectId: string; job: Job }) {
  const { client } = useSession();
  const fires = useApiQuery(["agents", "jobs", "fires", orgId, projectId, job.id], () => wrap(() => client.jobs.fires(orgId, projectId, job.id, { limit: 50 })));
  const versions = useApiQuery(["agents", "versions", orgId, projectId], () => wrap(() => client.agents.listVersions(orgId, projectId)), { enabled: job.spec.action.kind === "agent" });
  const [run, setRun] = React.useState<string | null>(null);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div>
          <CardTitle>History</CardTitle>
          <CardDescription>The latest 50 fires, times in {job.tz}.</CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => fires.reload()}>
          <RefreshCw /> Refresh
        </Button>
      </CardHeader>
      <CardContent>
        {fires.data ? (
          <FireHistoryView rows={(fires.data as JobFire[]).map((f) => fireRow(f, job.tz))} onOpenRun={setRun} />
        ) : (
          <p className="text-sm text-muted-foreground">{fires.error?.message ?? "Loading…"}</p>
        )}
      </CardContent>
      <RunDrawer orgId={orgId} runId={run} versions={versions.data ?? []} onClose={() => setRun(null)} />
    </Card>
  );
}

/**
 * Each fire: when, why, outcome, HTTP status and time, captured links and
 * values, the excerpt (when the API sends one), and the agent run it
 * started, which opens the run's trace (JB-12).
 */
export function FireHistoryView({ rows, onOpenRun }: { rows: FireRowView[]; onOpenRun?: (runId: string) => void }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">No fires yet.</p>;
  return (
    <ul className="divide-y text-sm" aria-label="Fires">
      {rows.map((r) => (
        <li key={r.id} className="space-y-1 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{r.when}</span>
            <OutcomePill label={r.outcome.label} tone={r.outcome.tone} />
            <span className="text-xs text-muted-foreground">
              {r.reason}
              {r.labels ? ` · ${r.labels}` : ""}
              {r.by ? ` · by ${r.by}` : ""}
            </span>
            {r.runId ? (
              <button type="button" onClick={() => onOpenRun?.(r.runId!)} className="font-mono text-xs text-primary hover:underline" aria-label={`Open run ${r.runId}`}>
                {r.runId}
              </button>
            ) : null}
            <span className="ml-auto text-xs text-muted-foreground">
              {r.status !== "—" ? `HTTP ${r.status} · ` : ""}
              {r.duration}
              {r.attempt ? ` · ${r.attempt}` : ""}
            </span>
          </div>
          {r.error ? <p className="text-xs text-destructive">{r.error}</p> : null}
          {r.links.length || r.values.length ? (
            <div className="flex flex-wrap gap-3 text-xs">
              {r.links.map((l) => (
                <a key={l.name} href={l.href} target="_blank" rel="noreferrer noopener" className="text-primary underline">
                  {l.name}
                </a>
              ))}
              {r.values.map((v) => (
                <span key={v.name} className="text-muted-foreground">
                  {v.name}: <span className="font-mono">{v.text}</span>
                </span>
              ))}
            </div>
          ) : null}
          {r.excerpt ? (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">Response</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono">{r.excerpt}</pre>
            </details>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
