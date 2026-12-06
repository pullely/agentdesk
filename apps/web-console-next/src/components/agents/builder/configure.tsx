"use client";

import * as React from "react";
import type { McpServer, ModelKey, SlackBinding, ToolGrant } from "@saas/contracts/agents";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, ImageUp, Plus, RotateCcw, Search, Trash2, Wrench } from "lucide-react";
import { AVATAR_CONTENT_TYPES, AVATAR_MAX_BYTES, checkAvatarUpload, isUploadedAvatarUrl } from "@saas/contracts/avatar";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useToast } from "@/components/ui/toast";
import { ModeSegments } from "./mode-segments";
import { OwnAppCard } from "./panels";
import { AgentAvatar } from "../agent-avatar";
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

export interface ConfigureProps {
  orgId: string;
  projectId: string;
  form: ConfigForm;
  setForm: (f: (old: ConfigForm) => ConfigForm) => void;
  keys: ModelKey[];
  onDelete: () => void;
  /** One line per section: the panel header, the phone rows. */
  summaries: Record<SectionId, string>;
  /** An avatar upload or reset was saved: its new URL, or "" for the generated one (AD-48). */
  onAvatarSaved?: (avatarUrl: string) => void;
}

/* ---------- desktop: sub-tabs and one section at a time (CR-7) ---------- */

/**
 * Configure's sections as vertical sub-tabs, one shown at a time. A hint on the
 * right (the model, the number of tools, of channels) says what is set without
 * a done mark. Arrow keys move between them.
 */
export function SubTabs({ value, onChange, hints }: { value: SectionId; onChange: (s: SectionId) => void; hints: Partial<Record<SectionId, string>> }) {
  const refs = React.useRef<(HTMLButtonElement | null)[]>([]);
  const move = (i: number, d: number) => {
    const n = (i + d + SECTIONS.length) % SECTIONS.length;
    refs.current[n]?.focus();
    onChange(SECTIONS[n]!.id);
  };
  return (
    <div role="tablist" aria-label="Configure sections" aria-orientation="vertical" className="sticky top-4 hidden w-44 shrink-0 flex-col gap-0.5 self-start border-l md:flex">
      {SECTIONS.map((s, i) => {
        const on = s.id === value;
        return (
          <button
            key={s.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`subtab-${s.id}`}
            aria-selected={on}
            aria-controls={`subpanel-${s.id}`}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(s.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                move(i, e.key === "ArrowDown" ? 1 : -1);
              }
            }}
            className={cn(
              "-ml-px flex items-center justify-between gap-2 border-l-2 px-3 py-1.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              on ? "border-primary bg-primary/[0.08] font-medium text-foreground" : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span className="truncate">{s.label}</span>
            {hints[s.id] ? <span className="max-w-[72px] truncate text-xs font-normal text-muted-foreground">{hints[s.id]}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function Panel({ id, title, aside, children }: { id: SectionId; title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section role="tabpanel" id={`subpanel-${id}`} aria-labelledby={`subtab-${id}`} className="rounded-lg border bg-card">
      <header className="flex items-center gap-3 border-b px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        {aside ? <span className="ml-auto min-w-0 truncate text-[13px] text-muted-foreground">{aside}</span> : null}
      </header>
      <div className="space-y-4 px-5 py-4">{children}</div>
    </section>
  );
}

/** The section the sub-tabs chose, as one panel. Details carries Delete below it. */
export function ConfigureSection({ section, ...props }: ConfigureProps & { section: SectionId }) {
  const label = SECTIONS.find((s) => s.id === section)!.label;
  return (
    <div className="min-w-0 space-y-3">
      <Panel id={section} title={label} aside={section === "details" ? null : props.summaries[section]}>
        <SectionFields section={section} {...props} tall />
      </Panel>
      {section === "details" ? <DeleteCard onDelete={props.onDelete} /> : null}
    </div>
  );
}

function SectionFields({ section, tall = false, ...props }: ConfigureProps & { section: SectionId; tall?: boolean }) {
  switch (section) {
    case "details":
      return <DetailsFields {...props} />;
    case "instructions":
      return <InstructionsFields {...props} tall={tall} />;
    case "model":
      return <ModelFields {...props} />;
    case "tools":
      return <ToolsFields orgId={props.orgId} projectId={props.projectId} />;
    case "answers":
      return <AnswersFields orgId={props.orgId} projectId={props.projectId} />;
  }
}

function DeleteCard({ onDelete }: { onDelete: () => void }) {
  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-card px-5 py-4">
      <div>
        <h2 className="text-[15px] font-semibold">Delete this agent</h2>
        <p className="text-[13px] text-muted-foreground">It stops answering in Slack at once. Its runs stay in the audit log.</p>
      </div>
      <Button variant="outline" className="border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={onDelete}>
        <Trash2 /> Delete
      </Button>
    </section>
  );
}

/* ---------- phone: grouped rows, each section in a sheet (CR-7) ---------- */

type PhoneSheet = SectionId | "description";

const rowCls = "flex min-h-[52px] w-full items-center gap-3 px-4 py-2 text-left active:bg-accent";

/**
 * Configure on a phone: grouped rows instead of the long form. Name and avatar
 * edit in place; the description and each section open a sheet from the bottom.
 */
export function ConfigureList(props: ConfigureProps) {
  const { form, setForm, summaries } = props;
  const [open, setOpen] = React.useState<PhoneSheet | null>(null);
  const title = open === "description" ? "Description" : open ? SECTIONS.find((s) => s.id === open)!.label : "";
  const inline = "min-w-0 flex-1 bg-transparent text-right text-base text-muted-foreground outline-none focus:text-foreground";

  return (
    <div className="space-y-6">
      <Group label="Details">
        <label className={rowCls}>
          <span className="text-base">Name</span>
          <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={inline} aria-label="Name in Slack" />
        </label>
        <div className="space-y-2 px-4 py-3">
          <span className="text-base">Avatar</span>
          <AvatarField {...props} />
        </div>
        <RowButton label="Description" value={form.description || "Not set"} onClick={() => setOpen("description")} />
      </Group>
      <Group label="How it works">
        {SECTIONS.filter((s) => s.id !== "details").map((s) => (
          <RowButton key={s.id} label={s.label} value={summaries[s.id]} onClick={() => setOpen(s.id)} />
        ))}
      </Group>
      <Group>
        <button type="button" onClick={props.onDelete} className="min-h-[52px] w-full text-center text-base text-destructive active:bg-accent">
          Delete agent
        </button>
      </Group>

      <Sheet open={open !== null} onOpenChange={(o) => (o ? undefined : setOpen(null))}>
        <SheetContent side="bottom" className="flex h-[92dvh] flex-col gap-0 rounded-t-2xl p-0" onOpenAutoFocus={(e) => e.preventDefault()}>
          <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
          <SheetHeader className="border-b px-4 pb-3 pt-2 pr-12">
            <SheetTitle className="text-base">{title}</SheetTitle>
            <SheetDescription className="sr-only">Edit {title.toLowerCase()}</SheetDescription>
          </SheetHeader>
          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
            {open === "description" ? (
              <textarea
                aria-label="Description"
                value={form.description}
                maxLength={280}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="What it does, in a line. Shown in the Agents list."
                className={cn(fieldCls, "min-h-[120px] py-2")}
              />
            ) : open ? (
              <SectionFields section={open} {...props} />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function Group({ label, children }: { label?: string; children: React.ReactNode }) {
  return (
    <div>
      {label ? <h3 className="px-4 pb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</h3> : null}
      <div className="divide-y overflow-hidden rounded-xl border bg-card">{children}</div>
    </div>
  );
}

function RowButton({ label, value, onClick }: { label: string; value: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={rowCls}>
      <span className="grid min-w-0 flex-1">
        <span className="text-base">{label}</span>
        <span className="truncate text-[13px] text-muted-foreground">{value}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/* ---------- the sections' fields ---------- */

const fieldCls = "w-full rounded-md border border-input bg-card px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm";

/**
 * The avatar (AD-48): the current one (the generated bot when none is set),
 * Upload image, Reset to generated, and an https URL as the second choice.
 * An upload or reset is saved at once; a pasted URL is saved with the draft.
 */
function AvatarField({ orgId, projectId, form, setForm, onAvatarSaved }: ConfigureProps) {
  const { client } = useSession();
  const { toast } = useToast();
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [preview, setPreview] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<"upload" | "reset" | null>(null);
  const uploaded = isUploadedAvatarUrl(form.avatar, projectId);
  React.useEffect(() => () => (preview ? URL.revokeObjectURL(preview) : undefined), [preview]);

  const upload = async (file: File) => {
    if (file.size > AVATAR_MAX_BYTES) return toast({ kind: "error", title: "Image too large", description: "An avatar is at most 256 KB." });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const check = checkAvatarUpload(file.type, bytes);
    if (!check.ok) return toast({ kind: "error", title: "Not uploaded", description: `The avatar must be ${check.reason}.` });
    setPreview(URL.createObjectURL(file));
    setBusy("upload");
    const r = await wrap(() => client.agents.uploadAvatar(orgId, projectId, bytes, check.contentType));
    setBusy(null);
    setPreview(null);
    if (!r.ok) return toast({ kind: "error", title: "Not uploaded", description: r.error.message });
    onAvatarSaved?.(r.data.avatarUrl ?? "");
    toast({ kind: "success", title: "Avatar uploaded" });
  };

  const reset = async () => {
    setBusy("reset");
    const r = await wrap(() => client.agents.resetAvatar(orgId, projectId));
    setBusy(null);
    if (!r.ok) return toast({ kind: "error", title: "Not reset", description: r.error.message });
    onAvatarSaved?.("");
    toast({ kind: "success", title: "Back to the generated avatar" });
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {preview ? (
          <img src={preview} alt="" aria-hidden className="h-14 w-14 shrink-0 rounded-lg object-cover opacity-70" />
        ) : (
          <AgentAvatar id={projectId} avatarUrl={form.avatar} className="h-14 w-14 rounded-lg" />
        )}
        <div className="flex flex-wrap gap-2">
          <input
            ref={fileRef}
            type="file"
            accept={AVATAR_CONTENT_TYPES.join(",")}
            className="hidden"
            aria-label="Avatar image"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void upload(file);
            }}
          />
          <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} loading={busy === "upload"} disabled={busy !== null}>
            <ImageUp /> Upload image
          </Button>
          {form.avatar ? (
            <Button type="button" variant="ghost" size="sm" onClick={reset} loading={busy === "reset"} disabled={busy !== null}>
              <RotateCcw /> Reset to generated
            </Button>
          ) : null}
        </div>
      </div>
      <p className="text-[13px] text-muted-foreground">
        {form.avatar ? (uploaded ? "Uploaded image." : "Image from a URL.") : "Generated from the agent — a bot on its own colour."} PNG, JPEG, WebP or GIF, up to 256 KB. Slack shows it
        when the agent posts.
      </p>
      <Input
        aria-label="Avatar URL (https)"
        inputMode="url"
        value={uploaded ? "" : form.avatar}
        onChange={(e) => setForm((f) => ({ ...f, avatar: e.target.value }))}
        placeholder="or paste an https URL"
      />
    </div>
  );
}

function DetailsFields(props: ConfigureProps) {
  const { form, setForm } = props;
  const set = <K extends keyof ConfigForm>(k: K) => (v: ConfigForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="agent-name">Name in Slack</Label>
          <Input id="agent-name" value={form.name} onChange={(e) => set("name")(e.target.value)} />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label>Avatar</Label>
        <AvatarField {...props} />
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
    </>
  );
}

function InstructionsFields({ form, setForm, tall }: ConfigureProps & { tall: boolean }) {
  const used = variablesUsed(form.prompt);
  return (
    <>
      <textarea
        aria-label="Instructions"
        className={cn(fieldCls, "py-2 font-mono leading-relaxed sm:text-[13px]", tall ? "min-h-[min(52vh,520px)]" : "min-h-[50dvh]")}
        value={form.prompt}
        onChange={(e) => setForm((f) => ({ ...f, prompt: e.target.value }))}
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
    </>
  );
}

function ModelFields({ form, setForm, keys }: ConfigureProps) {
  const set = <K extends keyof ConfigForm>(k: K) => (v: ConfigForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const choices = modelChoices(keys);
  const byok = !form.modelRef.startsWith("workers-ai:");
  return (
    <>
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
                "flex min-h-11 items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors",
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
          <select id="agent-key" className={cn(fieldCls, "h-11 sm:h-9")} value={form.keyId} onChange={(e) => set("keyId")(e.target.value)}>
            <option value="">Choose a key…</option>
            {keys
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
    </>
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

const MODE_PILL: Record<ToolMode, string> = {
  allow: "bg-success/15 text-success",
  approve: "bg-ask/15 text-ask",
  off: "bg-accent text-foreground",
};

function ToolsFields({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { grants, save } = useGrants(orgId, projectId);
  const servers = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));
  const [adding, setAdding] = React.useState(false);
  const list = grants.data ?? [];
  const setMode = (g: ToolGrant, m: ToolMode) => void save(withToolMode(list, g.serverId, g.toolName, m));

  return (
    <>
      <p className="text-[13px] text-muted-foreground">
        Only granted tools reach the model, and the policy checks every call. Ask first waits for someone to approve it in Slack. Changes save at once and reach Slack when
        you publish.
      </p>
      {grants.error ? <p className="text-sm text-destructive">{grants.error.message}</p> : null}
      {list.length > 0 ? (
        <ul className="divide-y rounded-md border">
          {list.map((g) => {
            const mode = toolMode(g.mode);
            return (
              <li key={grantKey(g)} className="flex items-center gap-3 px-3 py-2.5">
                <span className="hidden h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground sm:grid">
                  <Wrench className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-[13px]">{g.toolName === "*" ? "All tools" : g.toolName}</span>
                  <span className="block truncate text-xs text-muted-foreground">{serverName(g.serverId, servers.data ?? [])}</span>
                </span>
                <span className="hidden sm:block">
                  <ModeSegments label={g.toolName} value={mode} onChange={(m) => setMode(g, m)} />
                </span>
                {/* Phones: the system picker, not a three-way control too small to tap. */}
                <select
                  aria-label={`${g.toolName} mode`}
                  value={mode}
                  onChange={(e) => setMode(g, e.target.value as ToolMode)}
                  className={cn("h-9 shrink-0 appearance-none rounded-full px-3 text-center text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden", MODE_PILL[mode])}
                >
                  {(["allow", "approve", "off"] as const).map((m) => (
                    <option key={m} value={m}>
                      {TOOL_MODE_LABELS[m]}
                    </option>
                  ))}
                </select>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="rounded-md border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">{grants.loading ? "Loading…" : "No tools yet. It can only talk."}</p>
      )}
      <Button variant="outline" onClick={() => setAdding(true)}>
        <Plus /> Add tools
      </Button>
      <AddToolsSheet open={adding} onOpenChange={setAdding} grants={list} servers={servers.data ?? []} loading={servers.loading} onSave={save} />
    </>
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

function AnswersFields({ orgId, projectId }: { orgId: string; projectId: string }) {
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
    <>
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
                <select aria-label="Trigger" className={cn(fieldCls, "h-11 sm:h-9")} value={b.trigger} onChange={(e) => update(i, { trigger: e.target.value as SlackBinding["trigger"] })}>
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
                <select aria-label="Version" className={cn(fieldCls, "h-11 sm:col-span-2 sm:h-9 2xl:col-span-1")} value={b.runs} onChange={(e) => update(i, { runs: e.target.value as SlackBinding["runs"] })}>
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
    </>
  );
}

