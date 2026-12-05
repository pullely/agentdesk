"use client";

import * as React from "react";
import type { McpServer, ModelKey, SlackBinding, ToolGrant } from "@saas/contracts/agents";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus, Search, Trash2, Wrench } from "lucide-react";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";
import { OwnAppCard } from "./panels";
import {
  PROMPT_VARIABLES,
  SECTIONS,
  TOOL_MODE_LABELS,
  TRIGGER_LABELS,
  grantKey,
  modelChoices,
  serverName,
  toolCatalog,
  toolMode,
  variablesUsed,
  withToolMode,
  type SectionId,
  type ToolMode,
} from "./model";

export interface ConfigForm {
  name: string;
  description: string;
  avatar: string;
  prompt: string;
  modelRef: string;
  keyId: string;
  temperature: string;
  maxSteps: string;
}

export const grantsKey = (orgId: string, projectId: string) => ["agents", "grants", orgId, projectId];
export const bindingsKey = (orgId: string, projectId: string) => ["agents", "bindings", orgId, projectId];

/** The sticky outline beside the form: one link per section, with a done mark. */
export function Outline({ done }: { done: Record<SectionId, boolean> }) {
  return (
    <nav aria-label="Sections" className="sticky top-4 hidden w-44 shrink-0 self-start xl:block">
      <ol className="space-y-0.5 text-[13px]">
        {SECTIONS.map((s) => (
          <li key={s.id}>
            <a href={`#section-${s.id}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">
              <span
                className={cn(
                  "grid h-4 w-4 shrink-0 place-items-center rounded-full",
                  done[s.id] ? "bg-success text-success-foreground" : "border-2 border-input",
                )}
              >
                {done[s.id] ? <Check className="h-2.5 w-2.5" strokeWidth={3} /> : null}
              </span>
              {s.label}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

function Section({ id, title, summary, children, defaultOpen = true }: { id: SectionId; title: string; summary?: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <section id={`section-${id}`} className="scroll-mt-4 rounded-lg border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 px-5 py-3.5 text-left"
      >
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <span className="min-w-0 flex-1 truncate text-right text-[13px] text-muted-foreground">{open ? null : summary}</span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} />
      </button>
      {open ? <div className="space-y-4 border-t px-5 py-4">{children}</div> : null}
    </section>
  );
}

const fieldCls = "w-full rounded-md border border-input bg-card px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ConfigureForm(props: {
  orgId: string;
  projectId: string;
  form: ConfigForm;
  setForm: (f: (old: ConfigForm) => ConfigForm) => void;
  keys: ModelKey[];
  onDelete: () => void;
}) {
  const { form, setForm } = props;
  const set = <K extends keyof ConfigForm>(k: K) => (v: ConfigForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const choices = modelChoices(props.keys);
  const byok = !form.modelRef.startsWith("workers-ai:");
  const used = variablesUsed(form.prompt);
  const current = choices.find((c) => c.ref === form.modelRef);

  return (
    <div className="min-w-0 flex-1 space-y-3">
      <Section id="details" title="Details" summary={form.name}>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="agent-name">Name in Slack</Label>
            <Input id="agent-name" value={form.name} onChange={(e) => set("name")(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-avatar">Avatar URL (https)</Label>
            <Input id="agent-avatar" value={form.avatar} onChange={(e) => set("avatar")(e.target.value)} placeholder="https://…" />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-description">Description</Label>
          <Input
            id="agent-description"
            value={form.description}
            maxLength={280}
            onChange={(e) => set("description")(e.target.value)}
            placeholder="What it does, in a line. Shown in the Agents list."
          />
        </div>
      </Section>

      <Section id="instructions" title="Instructions" summary={form.prompt ? `${form.prompt.length} characters` : "Not written yet"}>
        <textarea
          aria-label="Instructions"
          className={cn(fieldCls, "min-h-[220px] py-2 font-mono text-[13px] leading-relaxed")}
          value={form.prompt}
          onChange={(e) => set("prompt")(e.target.value)}
          placeholder="You are {{bot_name}}, the on-call assistant for the platform team…"
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            Variables:{" "}
            {PROMPT_VARIABLES.map((v) => (
              <code key={v} className={cn("mr-1 rounded-sm px-1 py-0.5", used.includes(v) ? "bg-primary/10 text-primary" : "bg-muted")}>
                {v}
              </code>
            ))}
          </span>
          <span className="tabular-nums">{form.prompt.length} characters</span>
        </div>
        <p className="text-xs text-muted-foreground">agentdesk always puts its safety preamble before these instructions.</p>
      </Section>

      <Section id="model" title="Model" summary={current ? `${current.provider} · ${current.name}` : form.modelRef}>
        <div role="radiogroup" aria-label="Model" className="grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
          {choices.map((c) => {
            const on = c.ref === form.modelRef;
            return (
              <button
                key={c.ref}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setForm((f) => ({ ...f, modelRef: c.ref, keyId: c.byok ? f.keyId : "" }))}
                className={cn(
                  "flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors",
                  on ? "border-primary bg-primary/5 shadow-[inset_0_0_0_1px_hsl(var(--primary))]" : "hover:border-primary/60",
                )}
              >
                <span className={cn("mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border-2", on ? "border-primary" : "border-input")}>
                  {on ? <span className="h-2 w-2 rounded-full bg-primary" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{c.name}</span>
                  <span className="block text-xs text-muted-foreground">{c.byok ? `${c.provider} · your key` : `${c.provider} · included`}</span>
                </span>
              </button>
            );
          })}
        </div>
        {byok ? (
          <div className="space-y-1.5">
            <Label htmlFor="agent-key">Model key</Label>
            <select id="agent-key" className={cn(fieldCls, "h-9")} value={form.keyId} onChange={(e) => set("keyId")(e.target.value)}>
              <option value="">Choose a key…</option>
              {props.keys
                .filter((k) => form.modelRef.startsWith(`${k.provider}:`) && k.status === "valid")
                .map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label} · …{k.last4}
                  </option>
                ))}
            </select>
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="agent-temperature">Temperature</Label>
            <Input id="agent-temperature" inputMode="decimal" value={form.temperature} onChange={(e) => set("temperature")(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-steps">Max steps</Label>
            <Input id="agent-steps" inputMode="numeric" value={form.maxSteps} onChange={(e) => set("maxSteps")(e.target.value)} />
          </div>
        </div>
      </Section>

      <ToolsSection orgId={props.orgId} projectId={props.projectId} />

      <AnswersSection orgId={props.orgId} projectId={props.projectId} />

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-card px-5 py-4">
        <div>
          <h2 className="text-[15px] font-semibold">Delete this agent</h2>
          <p className="text-[13px] text-muted-foreground">It stops answering in Slack at once. Its runs stay in the audit log.</p>
        </div>
        <Button variant="outline" className="border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={props.onDelete}>
          <Trash2 /> Delete
        </Button>
      </section>
    </div>
  );
}

/* ---------- tools ---------- */

function useGrants(orgId: string, projectId: string) {
  const { client } = useSession();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const key = grantsKey(orgId, projectId);
  const grants = useApiQuery(key, () => wrap(() => client.agents.listGrants(orgId, projectId)));
  const save = async (next: ToolGrant[]) => {
    const prev = grants.data;
    queryClient.setQueryData(key, next);
    const r = await wrap(() => client.agents.replaceGrants(orgId, projectId, next));
    if (!r.ok) {
      queryClient.setQueryData(key, prev);
      toast({ kind: "error", title: "Tools not saved", description: r.error.message });
      return false;
    }
    queryClient.setQueryData(key, r.data);
    // A change opens a draft (AD-36): refetch the agent so the header offers Publish.
    void queryClient.invalidateQueries({ queryKey: ["agents", "bot", orgId, projectId] });
    return true;
  };
  return { grants, save };
}

function ModeSegments({ value, onChange, label }: { value: ToolMode; onChange: (m: ToolMode) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={`${label} mode`} className="inline-flex shrink-0 rounded-md border border-input bg-background p-0.5">
      {(["allow", "approve", "off"] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={value === m}
          onClick={() => onChange(m)}
          className={cn(
            "rounded-[4px] px-2.5 py-1 text-xs font-medium transition-colors",
            value === m
              ? m === "allow"
                ? "bg-success/15 text-success"
                : m === "approve"
                  ? "bg-ask/15 text-ask"
                  : "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {TOOL_MODE_LABELS[m]}
        </button>
      ))}
    </div>
  );
}

function ToolsSection({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { grants, save } = useGrants(orgId, projectId);
  const servers = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));
  const [adding, setAdding] = React.useState(false);
  const list = grants.data ?? [];
  const setMode = (g: ToolGrant, m: ToolMode) => void save(withToolMode(list, g.serverId, g.toolName, m));

  return (
    <Section id="tools" title="Tools" summary={`${list.length} granted`}>
      <p className="text-[13px] text-muted-foreground">
        Only granted tools reach the model, and the policy checks every call. Ask first waits for someone to approve it in Slack. Changes save at once and reach Slack when
        you publish.
      </p>
      {grants.error ? <p className="text-sm text-destructive">{grants.error.message}</p> : null}
      {list.length > 0 ? (
        <ul className="divide-y rounded-md border">
          {list.map((g) => (
            <li key={grantKey(g)} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                <Wrench className="h-3.5 w-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-[13px]">{g.toolName === "*" ? "All tools" : g.toolName}</span>
                <span className="block text-xs text-muted-foreground">{serverName(g.serverId, servers.data ?? [])}</span>
              </span>
              <ModeSegments label={g.toolName} value={toolMode(g.mode)} onChange={(m) => setMode(g, m)} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-md border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">{grants.loading ? "Loading…" : "No tools yet. It can only talk."}</p>
      )}
      <Button variant="outline" onClick={() => setAdding(true)}>
        <Plus /> Add tools
      </Button>
      <AddToolsSheet open={adding} onOpenChange={setAdding} grants={list} servers={servers.data ?? []} loading={servers.loading} onSave={save} />
    </Section>
  );
}

function AddToolsSheet(props: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  grants: ToolGrant[];
  servers: McpServer[];
  loading: boolean;
  onSave: (next: ToolGrant[]) => Promise<boolean>;
}) {
  const [q, setQ] = React.useState("");
  const query = q.trim().toLowerCase();
  const granted = new Set(props.grants.map(grantKey));
  const groups = toolCatalog(props.servers)
    .map((g) => ({ ...g, tools: g.tools.filter((t) => !query || `${t.name} ${t.description} ${g.name}`.toLowerCase().includes(query)) }))
    .filter((g) => g.tools.length > 0);

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent side="right" className="flex w-[440px] flex-col gap-0 bg-card p-0">
        <SheetHeader className="border-b px-5 py-4 pr-12">
          <SheetTitle className="text-base">Add tools</SheetTitle>
          <SheetDescription className="text-[13px]">Built-in tools, and the tools of each connector on the Connections page. A tool you add starts as Allow.</SheetDescription>
          <label className="mt-2 flex h-9 items-center gap-2 rounded-md border border-input bg-background px-3">
            <Search className="h-4 w-4 text-muted-foreground" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tools" className="h-full flex-1 bg-transparent text-sm outline-none" />
          </label>
        </SheetHeader>
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 scrollbar-thin">
          {groups.map((g) => (
            <div key={g.id}>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {g.name} <span className="font-normal">· {g.tools.length}</span>
              </h3>
              <ul className="divide-y rounded-md border">
                {g.tools.map((t) => {
                  const on = granted.has(`${g.id}/${t.name}`);
                  return (
                    <li key={t.name} className="flex items-center gap-3 px-3 py-2">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-[13px]">{t.name}</span>
                        {t.description ? <span className="block truncate text-xs text-muted-foreground">{t.description}</span> : null}
                      </span>
                      {on ? (
                        <span className="flex items-center gap-1 text-xs text-success">
                          <Check className="h-3.5 w-3.5" /> Added
                        </span>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => void props.onSave(withToolMode(props.grants, g.id, t.name, "allow"))}>
                          Add
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {props.loading ? <p className="text-sm text-muted-foreground">Loading connectors…</p> : null}
          {!props.loading && props.servers.length === 0 && !query ? (
            <p className="text-[13px] text-muted-foreground">Connect GitHub, Linear or any MCP server on the Connections page to add its tools here.</p>
          ) : null}
          {groups.length === 0 && query ? <p className="text-sm text-muted-foreground">No tool matches “{q}”.</p> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/* ---------- where it answers ---------- */

function AnswersSection({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const installs = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const bindings = useApiQuery(bindingsKey(orgId, projectId), () => wrap(() => client.agents.listBindings(orgId, projectId)));
  const [rows, setRows] = React.useState<SlackBinding[]>([]);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (bindings.data) setRows(bindings.data);
  }, [bindings.data]);
  const team = installs.data?.find((i) => i.status === "active")?.teamId ?? "";
  const dirty = JSON.stringify(rows) !== JSON.stringify(bindings.data ?? []);
  const update = (i: number, patch: Partial<SlackBinding>) => setRows(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const save = async () => {
    setBusy(true);
    const r = await wrap(() => client.agents.replaceBindings(orgId, projectId, rows));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "Not saved", description: r.error.message });
    queryClient.setQueryData(bindingsKey(orgId, projectId), r.data);
    toast({ kind: "success", title: "Saved where it answers" });
  };

  return (
    <Section id="answers" title="Where it answers" summary={bindings.data ? `${bindings.data.length} in Slack` : undefined}>
      {installs.loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {!installs.loading && !team ? (
        <p className="text-[13px] text-muted-foreground">Connect a Slack workspace on the Connections page to answer through the shared agentdesk app, or give this agent its own app below.</p>
      ) : null}
      {team ? (
        <>
          {rows.length === 0 ? <p className="rounded-md border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">Not in Slack yet.</p> : null}
          <ul className="space-y-2">
            {rows.map((b, i) => (
              <li key={i} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] 2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <select aria-label="Trigger" className={cn(fieldCls, "h-9")} value={b.trigger} onChange={(e) => update(i, { trigger: e.target.value as SlackBinding["trigger"] })}>
                  {(Object.keys(TRIGGER_LABELS) as SlackBinding["trigger"][]).map((t) => (
                    <option key={t} value={t}>
                      {TRIGGER_LABELS[t]}
                    </option>
                  ))}
                </select>
                <Input
                  aria-label={b.trigger === "command" ? "Command" : "Channel id"}
                  placeholder={b.trigger === "command" ? "command slug" : b.trigger === "dm" ? "its DMs" : "channel id (C…)"}
                  value={b.trigger === "command" ? (b.commandSlug ?? "") : b.channelId}
                  disabled={b.trigger === "dm"}
                  onChange={(e) => update(i, b.trigger === "command" ? { commandSlug: e.target.value } : { channelId: e.target.value })}
                />
                <select aria-label="Version" className={cn(fieldCls, "h-9 sm:col-span-2 2xl:col-span-1")} value={b.runs} onChange={(e) => update(i, { runs: e.target.value as SlackBinding["runs"] })}>
                  <option value="published">Runs the published version</option>
                  <option value="draft">Runs the draft (test channel)</option>
                </select>
                <Button variant="ghost" size="icon" aria-label="Remove" className="justify-self-end sm:col-start-3 sm:row-start-1 2xl:col-start-auto" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setRows([...rows, { teamId: team, channelId: "", runs: "published", trigger: "mention", commandSlug: null }])}>
              <Plus /> Add a channel
            </Button>
            <Button onClick={save} disabled={!dirty} loading={busy}>
              Save
            </Button>
          </div>
        </>
      ) : null}
      <OwnAppCard orgId={orgId} agentId={projectId} />
    </Section>
  );
}

