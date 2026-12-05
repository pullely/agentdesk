"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { Bot } from "@saas/contracts/agents";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FlaskConical } from "lucide-react";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { agentColor, initials } from "../identity";
import { saveDraft, withSavedDraft } from "../save-draft";
import { editedViaClient } from "../builder-mcp";
import { ConfigureForm, Outline, bindingsKey, grantsKey, type ConfigForm } from "./configure";
import { currentModel, draftChanges, sectionsDone } from "./model";
import { McpTab } from "./panels";
import { RunsTab } from "./runs";
import { VersionsTab } from "./versions";
import { PublishDialog } from "./publish-dialog";
import { TestPane } from "./test-pane";

/**
 * The agent builder (CR-5, design §5 of agentdesk-console-redesign). A header
 * with the name, status, live version and the count of unpublished changes;
 * Configure / Runs / Versions / MCP access tabs; Configure is the form beside
 * a 420px test pane (one column under 1000px, the pane behind a Test button).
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

type Tab = "configure" | "runs" | "versions" | "mcp";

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
  const [tab, setTab] = React.useState<Tab>("configure");
  const [saving, setSaving] = React.useState(false);
  const [publishing, setPublishing] = React.useState(false);
  const [testing, setTesting] = React.useState(false);

  const dirty = JSON.stringify(form) !== JSON.stringify(base);
  const live = Boolean(data.published);
  const changes = draftChanges(data.published, data.draft, grants.data ?? null);
  const validKeys = (keys.data ?? []).filter((k) => k.provider !== "exa");
  const byok = !form.modelRef.startsWith("workers-ai:");
  const done = sectionsDone({
    name: form.name,
    prompt: form.prompt,
    modelRef: form.modelRef,
    byokKeyMissing: byok && !form.keyId,
    grants: grants.data?.length ?? 0,
    bindings: bindings.data?.length ?? 0,
  });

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

  const runCount = runs.data ? (runs.data.length >= 50 ? "50+" : String(runs.data.length)) : null;

  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-4">
      <header className="flex flex-wrap items-center gap-3">
        <Link
          href={`/orgs/${orgSlug}/agents`}
          aria-label="Back to Agents"
          className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-sm font-semibold text-white" style={{ background: agentColor(projectId) }}>
          {initials(form.name)}
        </span>
        <div className="min-w-0 flex-1 basis-[220px]">
          <input
            aria-label="Agent name"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            className="-ml-1.5 w-full max-w-md truncate rounded-md border border-transparent bg-transparent px-1.5 text-xl font-semibold outline-none hover:border-input focus:border-input focus-visible:ring-2 focus-visible:ring-ring"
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
        <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
          <Button variant="outline" className="mr-auto sm:mr-0 min-[1000px]:hidden" onClick={() => setTesting(true)}>
            <FlaskConical /> Test
          </Button>
          <Button variant="outline" onClick={save} disabled={!dirty} loading={saving}>
            Save draft
          </Button>
          <Button onClick={() => setPublishing(true)} disabled={!data.draft || dirty}>
            {data.draft ? (live ? `Publish v${data.draft.version}` : "Publish") : "Published"}
          </Button>
        </div>
      </header>

      <TabsPrimitive.Root value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsPrimitive.List aria-label="Agent" className="flex gap-1 overflow-x-auto border-b">
          {(
            [
              ["configure", "Configure", null],
              ["runs", "Runs", runCount],
              ["versions", "Versions", null],
              ["mcp", "MCP access", null],
            ] as const
          ).map(([value, label, count]) => (
            <TabsPrimitive.Trigger
              key={value}
              value={value}
              className="-mb-px whitespace-nowrap rounded-t-sm border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:border-primary data-[state=active]:font-medium data-[state=active]:text-foreground"
            >
              {label}
              {count ? <span className="ml-1.5 text-xs text-muted-foreground">{count}</span> : null}
            </TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>

        <TabsPrimitive.Content value="configure" className="pt-4 focus:outline-none">
          <div className="flex items-start gap-5">
            <Outline done={done} />
            <ConfigureForm orgId={orgId} projectId={projectId} form={form} setForm={setForm} keys={validKeys} onDelete={remove} />
            <TestPane orgId={orgId} projectId={projectId} className="sticky top-4 hidden h-[calc(100dvh-220px)] min-h-[480px] w-[420px] shrink-0 min-[1000px]:flex" />
          </div>
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="runs" className="pt-4 focus:outline-none">
          <RunsTab orgId={orgId} projectId={projectId} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="versions" className="pt-4 focus:outline-none">
          <VersionsTab orgId={orgId} projectId={projectId} onChanged={reload} />
        </TabsPrimitive.Content>
        <TabsPrimitive.Content value="mcp" className="pt-4 focus:outline-none">
          <McpTab orgId={orgId} agentId={projectId} />
        </TabsPrimitive.Content>
      </TabsPrimitive.Root>

      <Sheet open={testing} onOpenChange={setTesting}>
        <SheetContent side="right" className="flex w-[440px] flex-col bg-card p-0 pt-12">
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
