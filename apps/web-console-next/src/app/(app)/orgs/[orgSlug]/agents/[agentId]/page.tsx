"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { AgentMcp, McpCapabilityMode, McpCapabilityName, AgentRun, Bot, BotConfigVersion, BotProfile, GrantMode, SlackBinding, ToolGrant } from "@saas/contracts/agents";
import { useQueryClient } from "@tanstack/react-query";
import { OrgScope } from "@/components/shell/org-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { agentColor, initials } from "@/components/agents/identity";
import { saveDraft, withSavedDraft } from "@/components/agents/save-draft";

// agentdesk (AD-16) — the agent builder: its instructions and model, tools,
// channels and runs on the left, a live test of the draft on the right, and
// publishing behind a diff of what changes.

const BUILTINS = ["getWeather", "throwDice", "searchWeb", "bash", "readFile", "writeFile"];
// Keep in step with WORKERS_AI_MODELS in packages/agent-core/src/refs.ts (AD-30).
const WORKERS_AI = ["@cf/zai-org/glm-5.3", "@cf/deepseek-ai/deepseek-v4.1-flash-1017", "@cf/google/gemma-4-26b-a4b-it", "@cf/qwen/qwen3.8-27b", "@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/openai/gpt-oss-120b"];
// Removed by Cloudflare on 2026-11-20; a bot saved with one runs on its replacement.
const RETIRED: Record<string, string> = {
  "workers-ai:@cf/moonshotai/kimi-k2.6": "workers-ai:@cf/zai-org/glm-5.3",
  "workers-ai:@cf/moonshotai/kimi-k2.5": "workers-ai:@cf/zai-org/glm-5.3",
  "workers-ai:@cf/qwen/qwen3-30b-a3b-fp8": "workers-ai:@cf/qwen/qwen3.8-27b",
};

export default function AgentPage() {
  const params = useParams<{ orgSlug: string; agentId: string }>();
  const orgSlug = params?.orgSlug ?? "";
  const agentId = params?.agentId ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Builder orgId={org.id} orgSlug={orgSlug} projectId={agentId} />}</OrgScope>;
}

function Builder({ orgId, orgSlug, projectId }: { orgId: string; orgSlug: string; projectId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const botKey = ["agents", "bot", orgId, projectId];
  const bot = useApiQuery(botKey, () => wrap(() => client.agents.getBot(orgId, projectId)));
  const keys = useApiQuery(["agents", "keys", orgId], () => wrap(() => client.agents.listModelKeys(orgId)));
  const draft = bot.data?.draft ?? bot.data?.published ?? null;
  const name = bot.data?.profile?.displayName ?? "Agent";
  const [publishing, setPublishing] = React.useState(false);

  if (bot.error) return <p className="text-sm text-destructive">{bot.error.code === "not_found" ? "This agent does not exist or you cannot open it." : bot.error.message}</p>;

  const live = Boolean(bot.data?.published);
  const versionLine = live
    ? `Published v${bot.data!.published!.version}${bot.data?.draft ? ` · draft v${bot.data.draft.version} has changes` : " · no unpublished changes"}`
    : bot.data?.draft
      ? `Draft v${bot.data.draft.version} · never published`
      : "";

  const remove = async () => {
    if (!window.confirm(`Delete ${name}? It stops answering in Slack at once.`)) return;
    const r = await wrap(() => client.agents.deleteAgent(orgId, projectId));
    if (!r.ok) return toast({ kind: "error", title: "Not deleted", description: r.error.message });
    toast({ kind: "success", title: `${name} deleted` });
    router.push(`/orgs/${orgSlug}/agents`);
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <Link href={`/orgs/${orgSlug}/agents`} className="text-sm font-bold text-muted-foreground hover:text-foreground">
        ← Agents
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-12 w-12 items-center justify-center rounded-xl text-lg font-black text-white" style={{ background: agentColor(projectId) }}>
            {initials(name)}
          </span>
          <div>
            <h1 className="text-2xl font-black tracking-tight">{name}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px]">
              <Badge variant={live ? "success" : "warning"}>{live ? "Live" : "Draft"}</Badge>
              <span className="text-muted-foreground">{versionLine}</span>
            </div>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={remove}>Delete</Button>
          <Button onClick={() => setPublishing(true)} disabled={!bot.data?.draft}>
            {bot.data?.draft ? (live ? `Publish v${bot.data.draft.version}` : "Publish to Slack") : "Published"}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-start gap-5">
        <div className="min-w-0 flex-[3_1_520px]">
          <Tabs defaultValue="agent">
            <TabsList>
              <TabsTrigger value="agent">Instructions &amp; model</TabsTrigger>
              <TabsTrigger value="tools">Tools</TabsTrigger>
              <TabsTrigger value="channels">Channels</TabsTrigger>
              <TabsTrigger value="mcp">MCP</TabsTrigger>
              <TabsTrigger value="runs">Runs</TabsTrigger>
              <TabsTrigger value="versions">Versions</TabsTrigger>
            </TabsList>
            <TabsContent value="agent">
              <AgentTab
                key={draft?.id ?? "new"}
                orgId={orgId}
                projectId={projectId}
                draft={draft}
                displayName={name}
                avatarUrl={bot.data?.profile?.avatarUrl ?? ""}
                keys={(keys.data ?? []).filter((k) => k.provider !== "exa" && k.status === "valid")}
                profileExists={Boolean(bot.data?.profile)}
                onSaved={(saved) => {
                  // AD-33: show the saved draft at once (version line, Publish
                  // button), then confirm with a refetch.
                  queryClient.setQueryData<Bot>(botKey, (old) => withSavedDraft(old, saved));
                  bot.reload();
                  toast({ kind: "success", title: "Draft saved" });
                }}
              />
            </TabsContent>
            <TabsContent value="tools">
              <ToolsTab orgId={orgId} projectId={projectId} />
            </TabsContent>
            <TabsContent value="channels">
              <ChannelsTab orgId={orgId} projectId={projectId} />
            </TabsContent>
            <TabsContent value="mcp">
              <McpTab orgId={orgId} agentId={projectId} />
            </TabsContent>
            <TabsContent value="runs">
              <RunsTab orgId={orgId} projectId={projectId} />
            </TabsContent>
            <TabsContent value="versions">
              <VersionsTab orgId={orgId} projectId={projectId} onChanged={() => bot.reload()} />
            </TabsContent>
          </Tabs>
        </div>
        <div className="min-w-0 flex-[2_1_360px]">
          <PlaygroundTab orgId={orgId} projectId={projectId} />
        </div>
      </div>

      {publishing && bot.data?.draft ? (
        <PublishDialog
          orgId={orgId}
          projectId={projectId}
          name={name}
          draft={bot.data.draft}
          published={bot.data.published}
          onClose={() => setPublishing(false)}
          onDone={() => {
            setPublishing(false);
            bot.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function grantLabel(g: ToolGrant): string {
  return `${g.serverId === "builtin" ? "" : "connector "}${g.toolName}: ${g.mode === "approve" ? "ask first" : g.mode}`;
}

function PublishDialog(props: {
  orgId: string;
  projectId: string;
  name: string;
  draft: BotConfigVersion;
  published: BotConfigVersion | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const grants = useApiQuery(["agents", "grants", props.orgId, props.projectId], () => wrap(() => client.agents.listGrants(props.orgId, props.projectId)));
  const [busy, setBusy] = React.useState(false);
  const before = props.published;
  const rows: { what: string; before: string; after: string }[] = [];
  if ((before?.systemPrompt ?? "") !== props.draft.systemPrompt) rows.push({ what: "Instructions", before: before?.systemPrompt || "—", after: props.draft.systemPrompt || "—" });
  if ((before?.modelRef ?? "") !== props.draft.modelRef) rows.push({ what: "Model", before: before?.modelRef ?? "—", after: props.draft.modelRef });
  if (JSON.stringify(before?.params ?? {}) !== JSON.stringify(props.draft.params)) rows.push({ what: "Settings", before: JSON.stringify(before?.params ?? {}), after: JSON.stringify(props.draft.params) });
  const g0 = (before?.toolGrants ?? []).map(grantLabel).sort().join(", ");
  const g1 = (grants.data ?? []).map(grantLabel).sort().join(", ");
  if (grants.data && g0 !== g1) rows.push({ what: "Tools", before: g0 || "none", after: g1 || "none" });

  const publish = async () => {
    setBusy(true);
    const r = await wrap(() => client.agents.publish(props.orgId, props.projectId));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "Not published", description: r.error.message });
    toast({ kind: "success", title: `${props.name} v${r.data.version} is live. New threads use it.` });
    props.onDone();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="publish-title" className="w-full max-w-2xl space-y-4 rounded-xl border bg-card p-6 shadow-lg">
        <h2 id="publish-title" className="text-xl font-black">
          Publish {props.name} v{props.draft.version}?
        </h2>
        <p className="text-sm text-muted-foreground">New Slack threads use this version. Threads already open keep the version they started on.</p>
        <div className="divide-y overflow-hidden rounded-lg border">
          {rows.length === 0 ? <div className="p-3 text-sm text-muted-foreground">No differences from the published version.</div> : null}
          {rows.map((r) => (
            <div key={r.what} className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 p-3 text-[13px]">
              <span className="font-bold text-muted-foreground">{r.what}</span>
              <div className="min-w-0 space-y-1">
                <div className="whitespace-pre-wrap break-words text-destructive line-through">{r.before}</div>
                <div className="whitespace-pre-wrap break-words text-success">{r.after}</div>
              </div>
            </div>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>Cancel</Button>
          <Button onClick={publish} disabled={busy}>{busy ? "Publishing…" : "Publish"}</Button>
        </div>
      </div>
    </div>
  );
}

function AgentTab(props: {
  orgId: string;
  projectId: string;
  draft: BotConfigVersion | null;
  displayName: string;
  avatarUrl: string;
  keys: { id: string; label: string; provider: string; last4: string }[];
  profileExists: boolean;
  onSaved: (saved: { draft: BotConfigVersion; profile: BotProfile | null }) => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const [name, setName] = React.useState(props.displayName);
  const [avatar, setAvatar] = React.useState(props.avatarUrl);
  const [prompt, setPrompt] = React.useState(props.draft?.systemPrompt ?? "");
  const [modelRef, setModelRef] = React.useState(() => { const m = props.draft?.modelRef ?? `workers-ai:${WORKERS_AI[0]}`; return RETIRED[m] ?? m; });
  const [keyId, setKeyId] = React.useState(props.draft?.providerKeyId ?? "");
  const [temperature, setTemperature] = React.useState(String(props.draft?.params.temperature ?? 0.3));
  const [maxSteps, setMaxSteps] = React.useState(String(props.draft?.params.maxSteps ?? 8));
  const [saving, setSaving] = React.useState(false);
  const byok = !modelRef.startsWith("workers-ai:");

  const save = async () => {
    setSaving(true);
    const r = await saveDraft(
      {
        updateProfile: (body) => wrap(() => client.agents.updateProfile(props.orgId, props.projectId, body)),
        updateDraft: (body) => wrap(() => client.agents.updateDraft(props.orgId, props.projectId, body)),
      },
      {
        profileExists: props.profileExists,
        before: { displayName: props.displayName, avatarUrl: props.avatarUrl },
        profile: { displayName: name, avatarUrl: avatar },
        draft: { systemPrompt: prompt, modelRef, providerKeyId: byok ? keyId || null : null, params: { temperature: Number(temperature), maxSteps: Number(maxSteps) } },
      },
    );
    setSaving(false);
    if (!r.ok) return toast({ kind: "error", title: r.title, description: r.message });
    props.onSaved({ draft: r.draft, profile: r.profile });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent</CardTitle>
        <CardDescription>
          The system prompt may use {"{{bot_name}}"}, {"{{user_name}}"}, {"{{channel}}"} and {"{{date}}"}. agentdesk always prepends its safety preamble.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>Name in Slack</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>Avatar URL (https)</Label>
            <Input value={avatar} onChange={(e) => setAvatar(e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <Label>System prompt</Label>
          <textarea className="min-h-[160px] w-full rounded-md border bg-background p-2 font-mono text-sm" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="You are {{bot_name}}, the on-call assistant for the platform team…" />
        </div>
        <div className="grid gap-3 sm:grid-cols-4">
          <div className="space-y-1 sm:col-span-2">
            <Label>Model</Label>
            <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={modelRef} onChange={(e) => setModelRef(e.target.value)}>
              {WORKERS_AI.map((m) => (
                <option key={m} value={`workers-ai:${m}`}>Workers AI · {m.replace("@cf/", "")}</option>
              ))}
              {props.keys.some((k) => k.provider === "openai") ? (
                <>
                  <option value="openai:gpt-4o">OpenAI · gpt-4o</option>
                  <option value="openai:gpt-4o-mini">OpenAI · gpt-4o-mini</option>
                </>
              ) : null}
              {props.keys.some((k) => k.provider === "anthropic") ? (
                <>
                  <option value="anthropic:claude-sonnet-5-5">Anthropic · claude-sonnet-5-5</option>
                  <option value="anthropic:claude-haiku-5-5">Anthropic · claude-haiku-5-5</option>
                </>
              ) : null}
            </select>
          </div>
          <div className="space-y-1">
            <Label>Temperature</Label>
            <Input value={temperature} onChange={(e) => setTemperature(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>Max steps</Label>
            <Input value={maxSteps} onChange={(e) => setMaxSteps(e.target.value)} />
          </div>
        </div>
        {byok ? (
          <div className="space-y-1">
            <Label>Model key</Label>
            <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={keyId} onChange={(e) => setKeyId(e.target.value)}>
              <option value="">Choose a key…</option>
              {props.keys
                .filter((k) => modelRef.startsWith(`${k.provider}:`))
                .map((k) => (
                  <option key={k.id} value={k.id}>{k.label} · …{k.last4}</option>
                ))}
            </select>
          </div>
        ) : null}
        <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save draft"}</Button>
      </CardContent>
    </Card>
  );
}

function ToolsTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const grants = useApiQuery(["agents", "grants", orgId, projectId], () => wrap(() => client.agents.listGrants(orgId, projectId)));
  const servers = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));
  const [local, setLocal] = React.useState<Record<string, GrantMode | "off">>({});
  React.useEffect(() => {
    if (!grants.data) return;
    const m: Record<string, GrantMode | "off"> = {};
    for (const g of grants.data) m[`${g.serverId}/${g.toolName}`] = g.mode;
    setLocal(m);
  }, [grants.data]);

  const rows: { serverId: string; serverName: string; tool: string; description: string }[] = [
    ...BUILTINS.map((t) => ({ serverId: "builtin", serverName: "built-in", tool: t, description: "" })),
    ...(servers.data ?? []).flatMap((s) => s.tools.map((t) => ({ serverId: s.id, serverName: s.name, tool: t.name, description: t.description }))),
  ];

  const save = async () => {
    const list: ToolGrant[] = Object.entries(local)
      .filter(([, mode]) => mode !== "off")
      .map(([k, mode]) => {
        const i = k.indexOf("/");
        return { serverId: k.slice(0, i), toolName: k.slice(i + 1), mode: mode as GrantMode };
      });
    const r = await wrap(() => client.agents.replaceGrants(orgId, projectId, list));
    if (!r.ok) return toast({ kind: "error", title: "Grants not saved", description: r.error.message });
    toast({ kind: "success", title: `${r.data.length} tools granted — publish to apply them in Slack` });
    grants.reload();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tools</CardTitle>
        <CardDescription>Only granted tools reach the model. Every call is checked by the policy; &ldquo;ask first&rdquo; posts Approve/Deny in Slack once approvals ship (AD2) — until then it is refused.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="divide-y rounded-md border">
          {rows.map((r) => {
            const k = `${r.serverId}/${r.tool}`;
            return (
              <li key={k} className="flex items-center justify-between gap-2 p-2 text-sm">
                <span className="min-w-0">
                  <span className="font-mono">{r.tool}</span> <Badge variant="outline">{r.serverName}</Badge>
                  {r.description ? <span className="block truncate text-xs text-muted-foreground">{r.description}</span> : null}
                </span>
                <select className="h-8 rounded-md border bg-background px-2 text-sm" value={local[k] ?? "off"} onChange={(e) => setLocal({ ...local, [k]: e.target.value as GrantMode | "off" })}>
                  <option value="off">not granted</option>
                  <option value="allow">allow</option>
                  <option value="approve">ask first</option>
                  <option value="deny">deny</option>
                </select>
              </li>
            );
          })}
        </ul>
        <Button onClick={save}>Save grants</Button>
      </CardContent>
    </Card>
  );
}

function ChannelsTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const installs = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const bindings = useApiQuery(["agents", "bindings", orgId, projectId], () => wrap(() => client.agents.listBindings(orgId, projectId)));
  const [rows, setRows] = React.useState<SlackBinding[]>([]);
  React.useEffect(() => {
    if (bindings.data) setRows(bindings.data);
  }, [bindings.data]);
  const team = installs.data?.find((i) => i.status === "active")?.teamId ?? "";
  const add = () => setRows([...rows, { teamId: team, channelId: "", runs: "published", trigger: "mention", commandSlug: null }]);
  const save = async () => {
    const r = await wrap(() => client.agents.replaceBindings(orgId, projectId, rows));
    if (!r.ok) return toast({ kind: "error", title: "Channels not saved", description: r.error.message });
    toast({ kind: "success", title: "Channels saved" });
    bindings.reload();
  };
  if (!team)
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">Connect a Slack workspace on the Connections page to answer through the shared agentdesk app — or give this agent its own app below.</p>
        <OwnAppCard orgId={orgId} agentId={projectId} />
      </div>
    );
  return (
    <div className="space-y-4">
    <Card>
      <CardHeader>
        <CardTitle>Channels</CardTitle>
        <CardDescription>Where this bot answers. A channel runs the published version, or the draft for testing.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {rows.map((b, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-5">
            <select className="h-9 rounded-md border bg-background px-2 text-sm" value={b.trigger} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, trigger: e.target.value as SlackBinding["trigger"] } : x)))}>
              <option value="mention">@mention in channel</option>
              <option value="all">every message in channel</option>
              <option value="dm">direct messages</option>
              <option value="command">/agent command</option>
            </select>
            <Input placeholder={b.trigger === "command" ? "command slug" : "channel id (C…)"} value={b.trigger === "command" ? b.commandSlug ?? "" : b.channelId} disabled={b.trigger === "dm"} onChange={(e) => setRows(rows.map((x, j) => (j === i ? (b.trigger === "command" ? { ...x, commandSlug: e.target.value } : { ...x, channelId: e.target.value }) : x)))} />
            <select className="h-9 rounded-md border bg-background px-2 text-sm" value={b.runs} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, runs: e.target.value as "draft" | "published" } : x)))}>
              <option value="published">runs the published version</option>
              <option value="draft">runs the draft (test channel)</option>
            </select>
            <Button variant="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        ))}
        <div className="flex gap-2">
          <Button variant="outline" onClick={add}>Add channel</Button>
          <Button onClick={save}>Save channels</Button>
        </div>
      </CardContent>
    </Card>
    <OwnAppCard orgId={orgId} agentId={projectId} />
    </div>
  );
}

/**
 * "Give this agent its own Slack app" (AD-17, design §1b): its own @handle,
 * avatar and DMs. 1 — the manifest agentdesk generated; 2 — create the app
 * with a configuration token, or from Slack's prefilled link and paste its
 * credentials; 3 — install it in a workspace.
 */
function OwnAppCard({ orgId, agentId }: { orgId: string; agentId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const own = useApiQuery(["agents", "own-app", orgId, agentId], () => wrap(() => client.agents.getAgentSlackApp(orgId, agentId)));
  const [mode, setMode] = React.useState<"token" | "manual">("token");
  const [token, setToken] = React.useState("");
  const [creds, setCreds] = React.useState({ apiAppId: "", clientId: "", clientSecret: "", signingSecret: "" });
  const [busy, setBusy] = React.useState(false);
  const [showManifest, setShowManifest] = React.useState(false);
  const here = () => `${window.location.origin}${window.location.pathname}`;
  const done = (installUrl?: string) => {
    setToken("");
    setCreds({ apiAppId: "", clientId: "", clientSecret: "", signingSecret: "" });
    own.reload();
    if (installUrl) window.location.assign(installUrl);
  };
  const create = async () => {
    setBusy(true);
    const r = await wrap(() => client.agents.createAgentSlackApp(orgId, agentId, { configToken: token.trim(), returnTo: here() }));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "App not created", description: r.error.message });
    toast({ kind: "success", title: "App created — now install it" });
    done(r.data.installUrl);
  };
  const register = async () => {
    setBusy(true);
    const r = await wrap(() => client.agents.registerAgentSlackApp(orgId, agentId, { ...creds, returnTo: here() }));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "App not registered", description: r.error.message });
    done(r.data.installUrl);
  };
  const install = async () => {
    const r = await wrap(() => client.agents.agentSlackInstallUrl(orgId, agentId, here()));
    if (!r.ok) return toast({ kind: "error", title: "Could not start the install", description: r.error.message });
    window.location.assign(r.data.installUrl);
  };
  const remove = async () => {
    if (!window.confirm("Remove this agent's own Slack app? Its installs stop answering; the agent goes back to the shared agentdesk app. Delete the app in Slack yourself if you no longer need it.")) return;
    const r = await wrap(() => client.agents.removeAgentSlackApp(orgId, agentId));
    if (!r.ok) return toast({ kind: "error", title: "Not removed", description: r.error.message });
    own.reload();
  };
  const copy = async () => {
    if (!own.data) return;
    await navigator.clipboard.writeText(JSON.stringify(own.data.manifest, null, 2));
    toast({ kind: "success", title: "Manifest copied" });
  };
  const app = own.data?.app;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Its own Slack app</CardTitle>
        <CardDescription>Its own @handle, avatar and DMs, instead of answering through the shared agentdesk app.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {own.loading ? <p className="text-muted-foreground">Loading…</p> : null}
        {own.error ? <p className="text-destructive">{own.error.message}</p> : null}
        {app ? (
          <div className="space-y-3">
            <p>
              App <span className="font-mono">{app.apiAppId}</span> · created {app.createdVia === "config_token" ? "by agentdesk" : "by hand"}
            </p>
            {app.installs.length ? (
              <ul className="list-disc pl-5">
                {app.installs.map((i) => (
                  <li key={i.teamId}>Installed in {i.teamName ?? i.teamId}</li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">Not installed in a workspace yet.</p>
            )}
            <div className="flex gap-2">
              <Button onClick={install}>{app.installs.length ? "Install in another workspace" : "Install in Slack"}</Button>
              <Button variant="ghost" onClick={remove}>Remove</Button>
            </div>
          </div>
        ) : own.data ? (
          <ol className="space-y-4">
            <li>
              <p className="font-bold">1 · The manifest</p>
              <p className="text-muted-foreground">agentdesk wrote it for this agent: its name, the scopes it needs, and request URLs that reach only this agent.</p>
              <div className="mt-2 flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setShowManifest(!showManifest)}>{showManifest ? "Hide" : "Show"} manifest</Button>
                <Button variant="outline" size="sm" onClick={copy}>Copy</Button>
              </div>
              {showManifest ? <pre className="mt-2 max-h-64 overflow-auto rounded-md border bg-muted p-2 text-xs">{JSON.stringify(own.data.manifest, null, 2)}</pre> : null}
            </li>
            <li>
              <p className="font-bold">2 · Create the app</p>
              <div className="mt-1 flex gap-3">
                <label className="flex items-center gap-1"><input type="radio" checked={mode === "token"} onChange={() => setMode("token")} /> With a configuration token (recommended)</label>
                <label className="flex items-center gap-1"><input type="radio" checked={mode === "manual"} onChange={() => setMode("manual")} /> In Slack, by hand</label>
              </div>
              {mode === "token" ? (
                <div className="mt-2 space-y-2">
                  <p className="text-muted-foreground">
                    In <a className="underline" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a>, generate an app configuration token for your workspace and paste it here. agentdesk uses it once to create the app and does not keep it.
                  </p>
                  <Input type="password" placeholder="xoxe.xoxp-…" value={token} onChange={(e) => setToken(e.target.value)} />
                  <Button onClick={create} disabled={busy || !token.trim()}>{busy ? "Creating…" : "Create the app"}</Button>
                </div>
              ) : (
                <div className="mt-2 space-y-2">
                  <p className="text-muted-foreground">
                    <a className="underline" href={own.data.createUrl} target="_blank" rel="noreferrer">Open Slack with this manifest</a> (or paste the copied manifest under Create New App → From a manifest), create it, then copy these from its Basic Information page:
                  </p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input placeholder="App ID (A…)" value={creds.apiAppId} onChange={(e) => setCreds({ ...creds, apiAppId: e.target.value.trim() })} />
                    <Input placeholder="Client ID" value={creds.clientId} onChange={(e) => setCreds({ ...creds, clientId: e.target.value.trim() })} />
                    <Input type="password" placeholder="Client Secret" value={creds.clientSecret} onChange={(e) => setCreds({ ...creds, clientSecret: e.target.value.trim() })} />
                    <Input type="password" placeholder="Signing Secret" value={creds.signingSecret} onChange={(e) => setCreds({ ...creds, signingSecret: e.target.value.trim() })} />
                  </div>
                  <Button onClick={register} disabled={busy || !creds.apiAppId || !creds.clientId || !creds.clientSecret || !creds.signingSecret}>{busy ? "Saving…" : "Save the app"}</Button>
                </div>
              )}
            </li>
            <li>
              <p className="font-bold">3 · Install it</p>
              <p className="text-muted-foreground">Once the app exists, Slack asks you to allow it in your workspace and brings you back here.</p>
            </li>
          </ol>
        ) : null}
      </CardContent>
    </Card>
  );
}

function PlaygroundTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const [messages, setMessages] = React.useState<{ role: "user" | "assistant"; content: string }[]>([]);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [trace, setTrace] = React.useState<AgentRun | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const send = async () => {
    if (!input.trim()) return;
    const next = [...messages, { role: "user" as const, content: input.trim() }];
    setMessages(next);
    setInput("");
    setBusy(true);
    setError(null);
    const r = await wrap(() => client.agents.playground(orgId, projectId, { messages: next }));
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setMessages([...next, { role: "assistant", content: r.data.reply }]);
    setTrace(r.data.run);
  };
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>Playground</CardTitle>
          <CardDescription>Chat with the draft config — same runtime, same policy, no Slack.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="min-h-[240px] space-y-2 rounded-md border p-3 text-sm">
            {messages.length === 0 ? <p className="text-muted-foreground">Say hello to your bot.</p> : null}
            {messages.map((m, i) => (
              <div key={i} className={m.role === "user" ? "text-right" : ""}>
                <span className={`inline-block whitespace-pre-wrap rounded-md px-3 py-2 ${m.role === "user" ? "bg-primary/10" : "bg-muted"}`}>{m.content}</span>
              </div>
            ))}
            {busy ? <p className="text-muted-foreground">thinking…</p> : null}
            {error ? <p className="text-destructive">{error}</p> : null}
          </div>
          <div className="flex gap-2">
            <Input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => (e.key === "Enter" ? void send() : undefined)} placeholder="Ask something…" />
            <Button onClick={send} disabled={busy}>Send</Button>
            <Button variant="ghost" onClick={() => { setMessages([]); setTrace(null); }}>Reset</Button>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Trace</CardTitle>
          <CardDescription>{trace ? `${trace.model ?? ""} · ${trace.tokensIn}/${trace.tokensOut} tokens · ${trace.latencyMs ?? 0} ms` : "The last run's steps."}</CardDescription>
        </CardHeader>
        <CardContent>
          <Steps run={trace} />
        </CardContent>
      </Card>
    </div>
  );
}

function Steps({ run }: { run: AgentRun | null }) {
  if (!run) return <p className="text-sm text-muted-foreground">No run yet.</p>;
  return (
    <ol className="space-y-2 text-xs">
      {run.error ? <li className="text-destructive">{run.error}</li> : null}
      {(run.steps ?? []).map((s) => (
        <li key={s.seq} className="rounded border p-2">
          <span className="font-medium">{s.kind}</span>
          {s.tool ? <span className="font-mono"> {s.tool}</span> : null}
          {s.policyDecision ? <Badge className="ml-1" variant={s.policyDecision === "allow" ? "success" : "destructive"}>{s.policyDecision}</Badge> : null}
          {s.durationMs !== null ? <span className="text-muted-foreground"> · {s.durationMs} ms</span> : null}
          {s.io ? <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-muted-foreground">{typeof s.io === "string" ? s.io : JSON.stringify(s.io)}</pre> : null}
        </li>
      ))}
    </ol>
  );
}

/** Every version, newest first; any earlier published one can go live again (AD-18). */
function VersionsTab({ orgId, projectId, onChanged }: { orgId: string; projectId: string; onChanged: () => void }) {
  const { client } = useSession();
  const { toast } = useToast();
  const versions = useApiQuery(["agents", "versions", orgId, projectId], () => wrap(() => client.agents.listVersions(orgId, projectId)));
  const [busy, setBusy] = React.useState<number | null>(null);
  const rollback = async (v: BotConfigVersion) => {
    if (!window.confirm(`Make v${v.version} live again? New Slack threads use it at once; threads already running keep the version they started on. Your draft is kept.`)) return;
    setBusy(v.version);
    const r = await wrap(() => client.agents.rollback(orgId, projectId, v.version));
    setBusy(null);
    if (!r.ok) return toast({ kind: "error", title: "Rollback failed", description: r.error.message });
    toast({ kind: "success", title: `v${r.data.version} is live` });
    versions.reload();
    onChanged();
  };
  const sorted = [...(versions.data ?? [])].sort((a, b) => b.version - a.version);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Versions</CardTitle>
        <CardDescription>Published versions are frozen — instructions, model and tool grants. Roll back to make one live again.</CardDescription>
      </CardHeader>
      <CardContent>
        {sorted.length > 0 ? (
          <ul className="divide-y rounded-md border text-sm">
            {sorted.map((v) => (
              <li key={v.id} className="flex items-center justify-between gap-3 p-3">
                <span className="min-w-0">
                  <span className="font-bold">v{v.version}</span>{" "}
                  <Badge variant={v.status === "published" ? "success" : v.status === "draft" ? "warning" : "outline"}>
                    {v.status === "published" ? "Live" : v.status === "draft" ? "Draft" : "Earlier"}
                  </Badge>{" "}
                  <span className="text-muted-foreground">
                    {v.modelRef} · {v.toolGrants.length} tools{v.publishedAt ? ` · published ${new Date(v.publishedAt).toLocaleString()}` : ""}
                  </span>
                </span>
                {v.status === "superseded" && v.publishedAt ? (
                  <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => rollback(v)}>
                    {busy === v.version ? "Rolling back…" : "Roll back to this"}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{versions.loading ? "Loading…" : versions.error ? versions.error.message : "No versions yet."}</p>
        )}
      </CardContent>
    </Card>
  );
}

const MCP_CAPS: { key: McpCapabilityName; label: string; hint: string }[] = [
  { key: "slack.read", label: "Read where it is present", hint: "inbox_list, thread_read, channel_list — its mentions, DMs and threads only" },
  { key: "slack.post", label: "Post as the agent", hint: "message_post, reaction_add — in channels it is in, with a \"via\" line" },
  { key: "agent.ask", label: "Ask the agent", hint: "agent_ask — run the agent itself and return its answer" },
  { key: "tools.use", label: "Use its tools", hint: "the agent's granted tools, under the same grants" },
];

/** Agents over MCP (AD-20): any MCP client can act as this agent, within what it allows here. */
function McpTab({ orgId, agentId }: { orgId: string; agentId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const mcp = useApiQuery(["agents", "mcp", orgId, agentId], () => wrap(() => client.agents.getAgentMcp(orgId, agentId)));
  const [name, setName] = React.useState("");
  const [fresh, setFresh] = React.useState<{ key: string; endpoint: string } | null>(null);
  const setMode = async (cap: McpCapabilityName, mode: McpCapabilityMode) => {
    const r = await wrap(() => client.agents.setAgentMcpCapabilities(orgId, agentId, { [cap]: mode }));
    if (!r.ok) return toast({ kind: "error", title: "Not saved", description: r.error.message });
    mcp.reload();
  };
  const createKey = async () => {
    const r = await wrap(() => client.agents.createAgentMcpKey(orgId, agentId, name.trim()));
    if (!r.ok) return toast({ kind: "error", title: "Key not created", description: r.error.message });
    setFresh({ key: r.data.key, endpoint: r.data.endpoint });
    setName("");
    mcp.reload();
  };
  const remove = async (id: string) => {
    if (!window.confirm("Remove this agent from the client? A client left with no agents is revoked.")) return;
    const r = await wrap(() => client.agents.removeAgentMcpClient(orgId, agentId, id));
    if (!r.ok) return toast({ kind: "error", title: "Not removed", description: r.error.message });
    mcp.reload();
  };
  const decide = async (id: string, approved: boolean) => {
    const r = await wrap(() => client.agents.decideAgentMcpApproval(orgId, agentId, id, approved));
    if (!r.ok) return toast({ kind: "error", title: "Not decided", description: r.error.message });
    toast({ kind: "success", title: approved ? "Approved — posted" : "Denied" });
    mcp.reload();
  };
  const data: AgentMcp | null = mcp.data ?? null;
  const snippet = fresh ? `claude mcp add --transport http agentdesk ${fresh.endpoint} --header "Authorization: Bearer ${fresh.key}"` : "";
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Over MCP</CardTitle>
          <CardDescription>
            Claude Code, Cursor or any MCP client can act as this agent — only where it is present in Slack, and only with what you allow here. Every call shows in Runs.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {data ? (
            <>
              <p>
                Endpoint <span className="font-mono">{data.endpoint}</span>
              </p>
              <ul className="divide-y rounded-md border">
                {MCP_CAPS.map((c) => (
                  <li key={c.key} className="flex flex-wrap items-center justify-between gap-2 p-3">
                    <span>
                      <span className="font-bold">{c.label}</span>
                      <br />
                      <span className="text-xs text-muted-foreground">{c.hint}</span>
                    </span>
                    <select className="h-9 rounded-md border bg-background px-2 text-sm" value={data.capabilities[c.key]} onChange={(e) => setMode(c.key, e.target.value as McpCapabilityMode)}>
                      <option value="off">Off</option>
                      <option value="allow">Allow</option>
                      <option value="approve">Ask first</option>
                    </select>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-muted-foreground">{mcp.loading ? "Loading…" : mcp.error?.message}</p>
          )}
        </CardContent>
      </Card>

      {data && data.approvals.length ? (
        <Card>
          <CardHeader>
            <CardTitle>Waiting for you</CardTitle>
            <CardDescription>Calls set to ask first. Only the person who connected the client can decide.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y rounded-md border text-sm">
              {data.approvals.map((a) => (
                <li key={a.id} className="flex flex-wrap items-start justify-between gap-2 p-3">
                  <span className="min-w-0">
                    <span className="font-bold">{a.clientName ?? "A client"}</span> wants <span className="font-mono">{a.tool}</span>
                    <pre className="mt-1 max-w-xl overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{JSON.stringify(a.input, null, 1)}</pre>
                  </span>
                  <span className="flex gap-2">
                    <Button size="sm" onClick={() => decide(a.id, true)}>Approve</Button>
                    <Button size="sm" variant="ghost" onClick={() => decide(a.id, false)}>Deny</Button>
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Connected clients</CardTitle>
          <CardDescription>Clients that can act as this agent. An API key is for a headless client; it acts with your access, re-checked on every call.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {data?.clients.length ? (
            <ul className="divide-y rounded-md border">
              {data.clients.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-2 p-3">
                  <span>
                    <span className="font-bold">{c.name}</span> <Badge variant="outline">{c.kind === "key" ? `key ${c.keyPrefix ?? ""}…` : "OAuth"}</Badge>{" "}
                    <span className="text-xs text-muted-foreground">{c.lastUsedAt ? `last used ${new Date(c.lastUsedAt).toLocaleString()}` : "never used"}</span>
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => remove(c.id)}>Remove</Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">No clients yet.</p>
          )}
          {fresh ? (
            <div className="space-y-2 rounded-md border border-primary p-3">
              <p className="font-bold">Copy this key now — it is not shown again.</p>
              <pre className="overflow-auto rounded bg-muted p-2 text-xs">{fresh.key}</pre>
              <p className="text-xs text-muted-foreground">For Claude Code:</p>
              <pre className="overflow-auto rounded bg-muted p-2 text-xs">{snippet}</pre>
              <Button size="sm" variant="outline" onClick={() => setFresh(null)}>Done</Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Input placeholder="Client name, e.g. Claude Code" value={name} onChange={(e) => setName(e.target.value)} />
              <Button onClick={createKey} disabled={!name.trim()}>Create API key</Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function RunsTab({ orgId, projectId }: { orgId: string; projectId: string }) {
  const { client } = useSession();
  const runs = useApiQuery(["agents", "runs", orgId, projectId], () => wrap(() => client.agents.listRuns(orgId, projectId, { limit: 50 })));
  const [open, setOpen] = React.useState<AgentRun | null>(null);
  const view = async (r: AgentRun) => {
    const full = await wrap(() => client.agents.getRun(orgId, r.id));
    if (full.ok) setOpen(full.data);
  };
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>Runs</CardTitle>
          <CardDescription>Every turn the bot answered, in Slack and the playground.</CardDescription>
        </CardHeader>
        <CardContent>
          {runs.data && runs.data.length > 0 ? (
            <ul className="divide-y rounded-md border text-sm">
              {runs.data.map((r) => (
                <li key={r.id}>
                  <button className="flex w-full items-center justify-between gap-2 p-2 text-left hover:bg-accent" onClick={() => view(r)}>
                    <span>
                      <Badge variant={r.status === "completed" ? "success" : r.status === "failed" ? "destructive" : "secondary"}>{r.status}</Badge>{" "}
                      <span className="text-muted-foreground">{r.source} · {r.env}</span>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {r.tokensIn}/{r.tokensOut} tok · {r.latencyMs ?? "–"} ms · {new Date(r.startedAt).toLocaleString()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{runs.loading ? "Loading…" : runs.error ? runs.error.message : "No runs yet."}</p>
          )}
          <Button className="mt-3" variant="outline" onClick={() => runs.reload()}>Refresh</Button>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Step trace</CardTitle>
          <CardDescription>{open ? `${open.model ?? ""} · ${open.error ?? open.status}` : "Pick a run."}</CardDescription>
        </CardHeader>
        <CardContent>
          <Steps run={open} />
        </CardContent>
      </Card>
    </div>
  );
}
