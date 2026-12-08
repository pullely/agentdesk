"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { Bot } from "@saas/contracts/agents";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FlaskConical, Sparkles } from "lucide-react";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { AgentAvatar } from "../agent-avatar";
import { saveDraft, withSavedDraft } from "../save-draft";
import { editedViaClient } from "../builder-mcp";
import { ConfigureList, ConfigureSection, SubTabs, bindingsKey, grantsKey, type ConfigForm } from "./configure";
import { answersSummary, currentModel, draftChanges, grantSummary, instructionsSummary, modelLabel, type SectionId } from "./model";
import { SummaryColumn } from "./summary";
import { McpTab } from "./panels";
import { RunsTab } from "./runs";
import { VersionsTab } from "./versions";
import { DataTab } from "./data";
import { JobsTab } from "./jobs";
import { PublishDialog } from "./publish-dialog";
import { TestPane } from "./test-pane";

/**
 * The agent builder (CR-5, design §5 of agentdesk-console-redesign; CR-7
 * layout). A header with the name, status, live version and the count of
 * unpublished changes; Configure / Runs / Versions / MCP access tabs.
 *
 * Desktop: the page uses the full width. Configure is sub-tabs beside one
 * section, with a summary column on the right. The test pane waits behind a
 * floating button (or T); opened, it docks where the summary was. Phones get
 * grouped rows, sheets, and Test / Save / Publish in a bar above the tab bar.
 */
export function AgentBuilder({ orgId, orgSlug, projectId }: { orgId: string; orgSlug: string; projectId: string }) {
  const { client } = useSession();
  const botKey = ["agents", "bot", orgId, projectId];
  const bot = useApiQuery(botKey, () => wrap(() => client.agents.getBot(orgId, projectId)));

  if (bot.error)
    return (
      <p className="text-sm text-destructive">{bot.error.code === "not_found" ? "This agent does not exist or you cannot open it." : bot.error.message}</p>
    );
  if (!bot.data)
    return (
      <div className="space-y-4">
        <Skeleton className="h-12 w-80" />
        <Skeleton className="h-9 w-96" />
        <Skeleton className="h-[480px] w-full" />
      </div>
    );
  // A new key once publishing clears the draft, so the form starts again from the live version.
  return <Loaded key={bot.data.draft?.id ?? bot.data.published?.id ?? "new"} orgId={orgId} orgSlug={orgSlug} projectId={projectId} data={bot.data} reload={bot.reload} />;
}

function initialForm(b: Bot): ConfigForm {
  const v = b.draft ?? b.published;
  return {
    name: b.profile?.displayName ?? "New agent",
    description: b.profile?.description ?? "",
    avatar: b.profile?.avatarUrl ?? "",
    prompt: v?.systemPrompt ?? "",
    modelRef: currentModel(v?.modelRef),
    keyId: v?.providerKeyId ?? "",
    temperature: String(v?.params.temperature ?? 0.3),
    maxSteps: String(v?.params.maxSteps ?? 8),
  };
}

type Tab = "configure" | "runs" | "versions" | "data" | "jobs" | "mcp";

const TEST_OPEN_KEY = "agentdesk.builder.testOpen";
const WIDE = "(min-width: 1000px)";

/** The docked test pane's open state, remembered between visits. */
function useDockedTest(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    try {
      setOpen(window.localStorage.getItem(TEST_OPEN_KEY) === "1");
    } catch {
      /* storage unavailable: start closed */
    }
  }, []);
  const set = React.useCallback((o: boolean) => {
    setOpen(o);
    try {
      window.localStorage.setItem(TEST_OPEN_KEY, o ? "1" : "0");
    } catch {
      /* not remembered */
    }
  }, []);
  return [open, set];
}

function typingIn(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

function Loaded({ orgId, orgSlug, projectId, data, reload }: { orgId: string; orgSlug: string; projectId: string; data: Bot; reload: () => void }) {
  const { client } = useSession();
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const botKey = ["agents", "bot", orgId, projectId];
  const keys = useApiQuery(["agents", "keys", orgId], () => wrap(() => client.agents.listModelKeys(orgId)));
  const grants = useApiQuery(grantsKey(orgId, projectId), () => wrap(() => client.agents.listGrants(orgId, projectId)));
  const bindings = useApiQuery(bindingsKey(orgId, projectId), () => wrap(() => client.agents.listBindings(orgId, projectId)));
  const runs = useApiQuery(["agents", "runs", orgId, projectId], () => wrap(() => client.agents.listRuns(orgId, projectId, { limit: 50 })));

  const [base, setBase] = React.useState(() => initialForm(data));
  const [form, setFormState] = React.useState(base);
  const setForm = React.useCallback((f: (old: ConfigForm) => ConfigForm) => setFormState(f), []);
  // ?tab=mcp opens a tab directly (a Slack card's "Review in agentdesk", SR-3).
  const asked = useSearchParams()?.get("tab");
  const [tab, setTab] = React.useState<Tab>(() => (asked === "runs" || asked === "versions" || asked === "data" || asked === "jobs" || asked === "mcp" ? asked : "configure"));
  const [saving, setSaving] = React.useState(false);
  const [publishing, setPublishing] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [docked, setDocked] = useDockedTest();
  const [section, setSection] = React.useState<SectionId>("details");

  const dirty = JSON.stringify(form) !== JSON.stringify(base);
  const live = Boolean(data.published);
  const changes = draftChanges(data.published, data.draft, grants.data ?? null);
  const validKeys = (keys.data ?? []).filter((k) => k.provider !== "exa");
  const byok = !form.modelRef.startsWith("workers-ai:");
  const model = modelLabel(form.modelRef);
  const summaries: Record<SectionId, string> = {
    details: form.description || form.name,
    instructions: instructionsSummary(form.prompt),
    model: byok && !form.keyId ? `${model} · choose a key` : model,
    tools: grants.data ? grantSummary(grants.data) : "…",
    answers: bindings.data ? answersSummary(bindings.data) : "…",
  };
  const hints: Partial<Record<SectionId, string>> = {
    model: form.modelRef.split("/").pop()?.split(":").pop() ?? "",
    ...(grants.data?.length ? { tools: String(grants.data.length) } : {}),
    ...(bindings.data?.length ? { answers: String(bindings.data.length) } : {}),
  };

  // Docked beside the form on a wide screen; a sheet anywhere narrower.
  const openTest = React.useCallback(() => {
    if (window.matchMedia(WIDE).matches) setDocked(true);
    else setTesting(true);
  }, [setDocked]);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "t" || e.metaKey || e.ctrlKey || e.altKey || typingIn(e.target) || tab !== "configure") return;
      e.preventDefault();
      if (window.matchMedia(WIDE).matches) setDocked(!docked);
      else setTesting((o) => !o);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, docked, setDocked]);

  const save = async () => {
    setSaving(true);
    const r = await saveDraft(
      {
        updateProfile: (body) => wrap(() => client.agents.updateProfile(orgId, projectId, body)),
        updateDraft: (body) => wrap(() => client.agents.updateDraft(orgId, projectId, body)),
      },
      {
        profileExists: Boolean(data.profile),
        before: { displayName: base.name, avatarUrl: base.avatar, description: base.description },
        profile: { displayName: form.name.trim() || "New agent", avatarUrl: form.avatar.trim(), description: form.description.trim() },
        draft: {
          systemPrompt: form.prompt,
          modelRef: form.modelRef,
          providerKeyId: byok ? form.keyId || null : null,
          params: { temperature: Number(form.temperature), maxSteps: Number(form.maxSteps) },
        },
      },
    );
    setSaving(false);
    if (!r.ok) return toast({ kind: "error", title: r.title, description: r.message });
    // AD-33: show the saved draft at once, then confirm with a refetch.
    queryClient.setQueryData<Bot>(botKey, (old) => withSavedDraft(old, r));
    setBase(form);
    void queryClient.invalidateQueries({ queryKey: ["agents", "list", orgId] });
    reload();
    toast({ kind: "success", title: "Draft saved" });
  };

  const remove = async () => {
    if (!window.confirm(`Delete ${form.name}? It stops answering in Slack at once.`)) return;
    const r = await wrap(() => client.agents.deleteAgent(orgId, projectId));
    if (!r.ok) return toast({ kind: "error", title: "Not deleted", description: r.error.message });
    toast({ kind: "success", title: `${form.name} deleted` });
    router.push(`/orgs/${orgSlug}/agents`);
  };

  const publishLabel = data.draft ? (live ? `Publish v${data.draft.version}` : "Publish") : "Published";
  // An upload or reset is saved at once (AD-48): the saved form and the form
  // both take the new avatar, so it is not an unsaved edit.
  const onAvatarSaved = (avatarUrl: string) => {
    setBase((b) => ({ ...b, avatar: avatarUrl }));
    setForm((f) => ({ ...f, avatar: avatarUrl }));
    queryClient.setQueryData<Bot>(botKey, (old) => (old?.profile ? { ...old, profile: { ...old.profile, avatarUrl: avatarUrl || null } } : old));
    void queryClient.invalidateQueries({ queryKey: ["agents", "list", orgId] });
  };
  const configure = { orgId, projectId, form, setForm, keys: validKeys, onDelete: remove, summaries, onAvatarSaved };

  const runCount = runs.data ? (runs.data.length >= 50 ? "50+" : String(runs.data.length)) : null;

  return (
    <div className="w-full space-y-4 pb-20 md:pb-0">
      <header className="flex flex-wrap items-center gap-3">
        <Link
          href={`/orgs/${orgSlug}/agents`}
          aria-label="Back to Agents"
          className="hidden h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:grid"
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <AgentAvatar id={projectId} avatarUrl={form.avatar} className="h-10 w-10 rounded-lg" />
        <div className="min-w-0 flex-1 basis-[180px]">
          <h1 className="truncate text-2xl font-bold leading-tight md:hidden">{form.name || "New agent"}</h1>
          <input
            aria-label="Agent name"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            className="-ml-1.5 hidden w-full max-w-md truncate rounded-md border border-transparent bg-transparent px-1.5 text-xl font-semibold outline-none hover:border-input focus:border-input focus-visible:ring-2 focus-visible:ring-ring md:block"
          />
          <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs font-medium",
                live ? "bg-success/15 text-success" : "bg-muted text-foreground",
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", live ? "bg-success" : "bg-muted-foreground")} />
              {live ? "Live" : "Draft"}
            </span>
            {live ? <span>v{data.published!.version} live</span> : <span>Never published</span>}
            {data.draft && changes.length > 0 ? (
              <span className="text-warning-foreground">
                · {changes.length} unpublished {changes.length === 1 ? "change" : "changes"}
              </span>
            ) : null}
            {editedViaClient(data.draft?.editedVia) ? (
              <span className="text-warning-foreground" title="The last change to this draft came over MCP. Review it before you publish.">
                · Draft edited by {editedViaClient(data.draft?.editedVia)} over MCP
              </span>
            ) : null}
            {dirty ? <span className="text-primary">· Unsaved edits</span> : null}
          </div>
        </div>
        <div className="hidden items-center gap-2 md:flex">
          <Button variant="outline" onClick={save} disabled={!dirty} loading={saving}>
            Save draft
          </Button>
          <Button onClick={() => setPublishing(true)} disabled={!data.draft || dirty}>
            {publishLabel}
          </Button>
        </div>
      </header>

      <TabsPrimitive.Root value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsPrimitive.List aria-label="Agent" className="-mx-4 flex gap-2 overflow-x-auto px-4 scrollbar-none md:mx-0 md:gap-1 md:border-b md:px-0">
          {(
            [
              ["configure", "Configure", null],
              ["runs", "Runs", runCount],
              ["versions", "Versions", null],
              ["data", "Data", null],
              ["jobs", "Jobs", null],
              ["mcp", "MCP access", null],
            ] as const
          ).map(([value, label, count]) => (
            <TabsPrimitive.Trigger
              key={value}
              value={value}
              className={cn(
                "whitespace-nowrap text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
                // Phones: pills you can scroll. Desktop: underlined tabs.
                "min-h-9 rounded-full border bg-card px-4 font-medium data-[state=active]:border-foreground data-[state=active]:bg-foreground data-[state=active]:text-background",
                "md:-mb-px md:min-h-0 md:rounded-none md:rounded-t-sm md:border-0 md:border-b-2 md:border-transparent md:bg-transparent md:px-3 md:py-2 md:font-normal md:text-muted-foreground md:hover:text-foreground md:data-[state=active]:border-primary md:data-[state=active]:bg-transparent md:data-[state=active]:font-medium md:data-[state=active]:text-foreground",
              )}
            >
              {label}
              {count ? <span className="ml-1.5 text-xs text-muted-foreground">{count}</span> : null}
            </TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>

        <TabsPrimitive.Content value="configure" className="pt-4 focus:outline-none">
          <div
            className={cn(
              "hidden items-start gap-5 md:grid md:grid-cols-[176px_minmax(0,1fr)]",
              docked
                ? "min-[1000px]:grid-cols-[176px_minmax(0,1fr)_clamp(360px,30vw,560px)]"
                : "xl:grid-cols-[176px_minmax(0,1fr)_clamp(300px,22vw,380px)]",
            )}
          >
            <SubTabs value={section} onChange={setSection} hints={hints} />
            <div className="min-w-0 max-w-[1100px]">
              <ConfigureSection section={section} {...configure} />
            </div>
            {!docked ? (
              <SummaryColumn
                className="sticky top-4 hidden xl:block"
                projectId={projectId}
                name={form.name}
                avatarUrl={form.avatar}
                description={form.description}
                rows={[
                  { section: "model", label: "Model", value: summaries.model },
                  { section: "tools", label: "Tools", value: summaries.tools },
                  { section: "answers", label: "Answers in", value: summaries.answers },
                  { section: "instructions", label: "Instructions", value: summaries.instructions },
                ]}
                runs={runs.data}
                runsLoading={runs.loading}
                liveVersion={data.published?.version ?? null}
                onSection={setSection}
                onAllRuns={() => setTab("runs")}
              />
            ) : null}
            {/* Kept mounted while minimized, so the conversation survives. */}
            <TestPane
              orgId={orgId}
              projectId={projectId}
              onMinimize={() => setDocked(false)}
              focus={docked}
              className={cn("sticky top-4 h-[calc(100dvh-220px)] min-h-[480px]", docked ? "hidden min-[1000px]:flex" : "hidden")}
            />
          </div>
          <div className="md:hidden">
            <ConfigureList {...configure} />
          </div>
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="runs" className="pt-4 focus:outline-none">
          <RunsTab orgId={orgId} projectId={projectId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="versions" className="pt-4 focus:outline-none">
          <VersionsTab orgId={orgId} projectId={projectId} onChanged={reload} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="data" className="pt-4 focus:outline-none">
          <DataTab orgId={orgId} orgSlug={orgSlug} projectId={projectId} agentName={form.name || "agent"} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="jobs" className="pt-4 focus:outline-none">
          <JobsTab orgId={orgId} projectId={projectId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="mcp" className="pt-4 focus:outline-none">
          <McpTab orgId={orgId} agentId={projectId} />
        </TabsPrimitive.Content>
      </TabsPrimitive.Root>

      {tab === "configure" ? (
        <button
          type="button"
          onClick={openTest}
          aria-label="Test the draft (T)"
          className={cn(
            "fixed bottom-6 right-6 z-30 hidden h-11 items-center gap-2 rounded-full bg-primary pl-3.5 pr-4 text-sm font-medium text-primary-foreground shadow-lg shadow-black/25 transition-[filter] hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 md:inline-flex",
            docked && "min-[1000px]:hidden",
          )}
        >
          <Sparkles className="h-4 w-4" />
          Test the draft
          <kbd className="rounded border border-current px-1 font-sans text-[11px] opacity-75">T</kbd>
        </button>
      ) : null}

      {/* Phones: Test, Save and Publish in a bar above the tab bar. */}
      <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-30 flex gap-2 border-t bg-background/95 px-4 py-2.5 backdrop-blur-md md:hidden">
        <Button variant="outline" className="h-11 flex-1 text-base" onClick={() => setTesting(true)}>
          <FlaskConical /> Test
        </Button>
        <Button variant="outline" className="h-11 flex-1 text-base" onClick={save} disabled={!dirty} loading={saving}>
          Save
        </Button>
        <Button className="h-11 flex-1 text-base" onClick={() => setPublishing(true)} disabled={!data.draft || dirty}>
          {data.draft ? "Publish" : "Published"}
        </Button>
      </div>

      <Sheet open={testing} onOpenChange={setTesting}>
        <SheetContent side="right" className="flex w-full max-w-none flex-col bg-card p-0 pt-12 sm:w-[440px]">
          <SheetTitle className="sr-only">Test the draft</SheetTitle>
          <TestPane orgId={orgId} projectId={projectId} className="min-h-0 flex-1 rounded-none border-0 border-t" />
        </SheetContent>
      </Sheet>

      {data.draft ? (
        <PublishDialog
          orgId={orgId}
          projectId={projectId}
          name={form.name}
          draft={data.draft}
          published={data.published}
          grants={grants.data ?? null}
          bindings={bindings.data ?? null}
          open={publishing}
          onOpenChange={setPublishing}
          onDone={() => {
            setPublishing(false);
            void queryClient.invalidateQueries({ queryKey: ["agents", "list", orgId] });
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
