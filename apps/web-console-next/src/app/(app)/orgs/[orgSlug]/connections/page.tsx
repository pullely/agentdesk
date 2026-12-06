"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import type { McpServer, ModelKey, ModelKeyProvider, SlackInstallation } from "@saas/contracts/agents";
import { OrgScope } from "@/components/shell/org-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/toast";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { managementView } from "@/components/agents/slack-admin";
import { approvalChange } from "@/components/agents/builder-mcp";
import { relayRows } from "@/components/agents/relays-model";

// agentdesk — the org's Agents area: Slack connections, model keys (BYOK),
// MCP connectors. Each bot (a project) is configured on its Bot page.

export default function ConnectionsPage() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Inner orgId={org.id} />}</OrgScope>;
}

type AuthChoice = McpServer["authType"];
const AUTH_LABEL: Record<AuthChoice, string> = {
  none: "No sign-in",
  bearer: "Bearer token",
  oauth: "OAuth — one org account",
  "user-oauth": "OAuth — each person's account",
};

const PROVIDERS: { value: ModelKeyProvider; label: string }[] = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openai-compatible", label: "OpenAI-compatible" },
  { value: "exa", label: "Exa (web search tool)" },
];

function Inner({ orgId }: { orgId: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const slack = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const slackAdmin = useApiQuery(["agents", "slack-admin", orgId], () => wrap(() => client.agents.slackAdmin(orgId)));
  // SR-4: agents an MCP client asked to create, waiting for approval.
  const orgRequests = useApiQuery(["agents", "mcp-org-approvals", orgId], () => wrap(() => client.agents.listOrgMcpApprovals(orgId)));
  // SR-8: Claude sessions relaying over Slack.
  const relays = useApiQuery(["agents", "relays", orgId], () => wrap(() => client.agents.listRelays(orgId)));
  const decideRequest = async (id: string, approved: boolean) => {
    const r = await wrap(() => client.agents.decideOrgMcpApproval(orgId, id, approved));
    if (!r.ok) return toast({ kind: "error", title: "Not decided", description: r.error.message });
    toast({ kind: "success", title: approved ? "Approved" : "Denied" });
    orgRequests.reload();
  };
  const keys = useApiQuery(["agents", "keys", orgId], () => wrap(() => client.agents.listModelKeys(orgId)));
  const connectors = useApiQuery(["agents", "connectors", orgId], () => wrap(() => client.agents.listConnectors(orgId)));

  // ── Slack ──
  const addToSlack = async () => {
    const r = await wrap(() => client.agents.slackInstallUrl(orgId, window.location.href));
    if (!r.ok) return toast({ kind: "error", title: "Slack is not available yet", description: r.error.message });
    window.location.href = r.data.url;
  };
  const [app, setApp] = React.useState({ apiAppId: "", teamId: "", botToken: "", signingSecret: "" });
  const registerApp = async () => {
    const r = await wrap(() =>
      client.agents.registerSlackApp(orgId, {
        apiAppId: app.apiAppId.trim(),
        teamId: app.teamId.trim(),
        botToken: app.botToken.trim(),
        ...(app.signingSecret.trim() ? { signingSecret: app.signingSecret.trim() } : {}),
      }),
    );
    if (!r.ok) return toast({ kind: "error", title: "Could not register the app", description: r.error.message });
    setApp({ apiAppId: "", teamId: "", botToken: "", signingSecret: "" });
    toast({ kind: "success", title: `Connected ${r.data.teamName ?? r.data.teamId}` });
    slack.reload();
  };
  // SR-2: the private management channel, made again when it was archived or never made.
  const makeChannel = async () => {
    const r = await wrap(() => client.agents.setManagementChannel(orgId, {}));
    if (!r.ok) return toast({ kind: "error", title: "Could not create the channel", description: r.error.message });
    toast({ kind: "success", title: `Created #${r.data.name ?? "agentdesk-admins"}` });
    slackAdmin.reload();
  };
  const unlinkMe = async () => {
    const own = slackAdmin.data?.links.find((l) => l.you);
    if (!own) return;
    const r = await wrap(() => client.agents.unlinkSlack(orgId, own.teamId, own.slackUserId));
    if (!r.ok) return toast({ kind: "error", title: "Could not unlink", description: r.error.message });
    slackAdmin.reload();
  };
  const removeInstall = async (i: SlackInstallation) => {
    const r = await wrap(() => client.agents.removeSlackInstallation(orgId, `${i.teamId}`));
    if (!r.ok) return toast({ kind: "error", title: "Could not disconnect", description: r.error.message });
    slack.reload();
  };

  // ── Model keys ──
  const [key, setKey] = React.useState<{ provider: ModelKeyProvider; label: string; key: string; baseUrl: string }>({ provider: "openai", label: "", key: "", baseUrl: "" });
  const [savingKey, setSavingKey] = React.useState(false);
  const addKey = async () => {
    setSavingKey(true);
    const r = await wrap(() =>
      client.agents.addModelKey(orgId, {
        provider: key.provider,
        key: key.key.trim(),
        ...(key.label.trim() ? { label: key.label.trim() } : {}),
        ...(key.provider === "openai-compatible" ? { baseUrl: key.baseUrl.trim() } : {}),
      }),
    );
    setSavingKey(false);
    if (!r.ok) return toast({ kind: "error", title: "Key not saved", description: r.error.message });
    setKey({ provider: key.provider, label: "", key: "", baseUrl: "" });
    toast({ kind: "success", title: `Saved ${r.data.label} (…${r.data.last4})` });
    keys.reload();
  };
  const removeKey = async (k: ModelKey) => {
    const r = await wrap(() => client.agents.removeModelKey(orgId, k.id));
    if (!r.ok) return toast({ kind: "error", title: "Could not remove", description: r.error.message });
    keys.reload();
  };

  // ── Connectors ──
  const [mcp, setMcp] = React.useState<{ name: string; url: string; token: string; auth: AuthChoice }>({ name: "", url: "", token: "", auth: "none" });
  const [savingMcp, setSavingMcp] = React.useState(false);
  const returnTo = () => (typeof window === "undefined" ? "" : `${window.location.origin}${window.location.pathname}`);
  const addConnector = async () => {
    setSavingMcp(true);
    const oauth = mcp.auth === "oauth" || mcp.auth === "user-oauth";
    const r = await wrap(() =>
      client.agents.addConnector(orgId, {
        name: mcp.name.trim(),
        url: mcp.url.trim(),
        authType: mcp.auth,
        ...(mcp.auth === "bearer" ? { token: mcp.token.trim() } : {}),
        ...(oauth ? { returnTo: returnTo() } : {}),
      }),
    );
    setSavingMcp(false);
    if (!r.ok) return toast({ kind: "error", title: "Connector not added", description: r.error.message });
    setMcp({ name: "", url: "", token: "", auth: "none" });
    // OAuth: the provider asks you to sign in and approve, then sends you back here.
    if (r.data.authorizeUrl) {
      window.location.assign(r.data.authorizeUrl);
      return;
    }
    toast({ kind: "success", title: `Added ${r.data.name} — ${r.data.tools.length} tools` });
    connectors.reload();
  };
  const authorize = async (s: McpServer) => {
    const r = await wrap(() => client.agents.authorizeConnector(orgId, s.id, returnTo()));
    if (!r.ok) return toast({ kind: "error", title: "Could not start authorization", description: r.error.message });
    window.location.assign(r.data.authorizeUrl);
  };
  const sync = async (s: McpServer) => {
    const r = await wrap(() => client.agents.syncConnector(orgId, s.id));
    if (!r.ok) return toast({ kind: "error", title: "Sync failed", description: r.error.message });
    toast({
      kind: r.data.changedTools.length ? "error" : "success",
      title: r.data.changedTools.length ? `Changed descriptions: ${r.data.changedTools.join(", ")} — re-grant them` : `${r.data.tools.length} tools, no changes`,
    });
    connectors.reload();
  };
  const removeConnector = async (s: McpServer) => {
    const r = await wrap(() => client.agents.removeConnector(orgId, s.id));
    if (!r.ok) return toast({ kind: "error", title: "Could not remove", description: r.error.message });
    connectors.reload();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-black tracking-tight">Connections</h1>
        <p className="text-sm text-muted-foreground">
          Connected once for the whole organization. Each agent then picks what it may use.
        </p>
      </div>

      {orgRequests.data && orgRequests.data.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Waiting for approval</CardTitle>
            <CardDescription>MCP clients asked to create agents. The person who connected the client, or an org admin, decides.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y rounded-md border">
              {orgRequests.data.map((a) => (
                <li key={a.id} className="space-y-2 p-3 text-sm">
                  <p>
                    <span className="font-medium">{a.clientName ?? "An MCP client"}</span> asks: {a.tool === "builder_agent_create" ? `create “${String(a.input.name ?? "")}”` : a.tool === "relay_agent_create" ? `create the relay agent “${String(a.input.name ?? "")}”` : a.tool}
                  </p>
                  {(approvalChange(a.tool, a.input) ?? (Array.isArray(a.input.change) ? (a.input.change as string[]) : [])).map((l) => (
                    <p key={l} className="font-mono text-xs text-muted-foreground">{l}</p>
                  ))}
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => decideRequest(a.id, true)}>Approve</Button>
                    <Button size="sm" variant="outline" onClick={() => decideRequest(a.id, false)}>Deny</Button>
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {relays.data && relays.data.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Relays</CardTitle>
            <CardDescription>Claude sessions reporting and asking in Slack, each in its own thread. Reply there; type stop, pause or resume to steer one.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y rounded-md border">
              {relayRows(relays.data).slice(0, 20).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <span className="min-w-0">
                    <span className="font-medium">{r.title}</span>{" "}
                    <Badge variant={r.live ? "success" : "secondary"}>{r.state}</Badge>
                    <br />
                    <span className="text-xs text-muted-foreground">
                      {r.who}
                      {r.openQuestions ? ` · ${r.openQuestions} open question${r.openQuestions === 1 ? "" : "s"}` : ""}
                    </span>
                  </span>
                  <a className="text-xs underline" href={r.threadUrl} target="_blank" rel="noreferrer">Open thread</a>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Slack</CardTitle>
          <CardDescription>Workspaces your bots answer in. One workspace can hold several bots.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button onClick={addToSlack}>Add to Slack</Button>
          </div>
          {slack.data && slack.data.length > 0 ? (
            <ul className="divide-y rounded-md border">
              {slack.data.map((i) => (
                <li key={`${i.teamId}`} className="flex items-center justify-between gap-2 p-3 text-sm">
                  <span>
                    <span className="font-medium">{i.teamName ?? i.teamId}</span>{" "}
                    <Badge variant="secondary">{i.mode === "byo" ? "own app" : "shared app"}</Badge>{" "}
                    <Badge variant={i.status === "active" ? "success" : "destructive"}>{i.status}</Badge>
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => removeInstall(i)}>Disconnect</Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{slack.loading ? "Loading…" : slack.error ? slack.error.message : "No Slack workspace connected yet."}</p>
          )}
          {slackAdmin.data ? (
            <div className="space-y-2 rounded-md border p-3 text-sm">
              <p className="font-medium">Management channel</p>
              <p className="text-muted-foreground">{managementView(slackAdmin.data).channel}</p>
              <div className="flex flex-wrap items-center gap-2">
                {managementView(slackAdmin.data).action === "reinstall" ? <Button size="sm" variant="outline" onClick={addToSlack}>Reinstall the Slack app</Button> : null}
                {managementView(slackAdmin.data).action === "create" ? <Button size="sm" variant="outline" onClick={makeChannel}>Create #agentdesk-admins</Button> : null}
              </div>
              <p className="text-muted-foreground">{managementView(slackAdmin.data).mine}</p>
              {slackAdmin.data.links.some((l) => l.you) ? <Button size="sm" variant="ghost" onClick={unlinkMe}>Unlink my Slack account</Button> : null}
              {slackAdmin.data.isAdmin && slackAdmin.data.links.length > 0 ? (
                <p className="text-xs text-muted-foreground">{slackAdmin.data.links.length} linked Slack account{slackAdmin.data.links.length === 1 ? "" : "s"} in this organization.</p>
              ) : null}
            </div>
          ) : null}
          <details className="rounded-md border p-3">
            <summary className="cursor-pointer text-sm font-medium">Register a Slack app you created</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="App ID (A…)" value={app.apiAppId} onChange={(v) => setApp({ ...app, apiAppId: v })} />
              <Field label="Team ID (T…)" value={app.teamId} onChange={(v) => setApp({ ...app, teamId: v })} />
              <Field label="Bot token (xoxb-…)" type="password" value={app.botToken} onChange={(v) => setApp({ ...app, botToken: v })} />
              <Field label="Signing secret (your own app)" type="password" value={app.signingSecret} onChange={(v) => setApp({ ...app, signingSecret: v })} />
            </div>
            <Button className="mt-3" variant="outline" onClick={registerApp} disabled={!app.apiAppId || !app.teamId || !app.botToken}>
              Register
            </Button>
          </details>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Model keys</CardTitle>
          <CardDescription>Workers AI is included. Bring your own OpenAI, Anthropic or compatible key — verified on save, stored encrypted, shown only by its last four characters.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {keys.data && keys.data.length > 0 ? (
            <ul className="divide-y rounded-md border">
              {keys.data.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-2 p-3 text-sm">
                  <span>
                    <span className="font-medium">{k.label}</span> <span className="text-muted-foreground">{k.provider} · …{k.last4}</span>{" "}
                    <Badge variant={k.status === "valid" ? "success" : "warning"}>{k.status}</Badge>
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => removeKey(k)}>Remove</Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{keys.loading ? "Loading…" : keys.error ? keys.error.message : "No keys yet — bots use Workers AI."}</p>
          )}
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label>Provider</Label>
              <select className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={key.provider} onChange={(e) => setKey({ ...key, provider: e.target.value as ModelKeyProvider })}>
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>{p.label}</option>
                ))}
              </select>
            </div>
            <Field label="Label" value={key.label} onChange={(v) => setKey({ ...key, label: v })} />
            <Field label="Key" type="password" value={key.key} onChange={(v) => setKey({ ...key, key: v })} />
            {key.provider === "openai-compatible" ? <Field label="Base URL (https)" value={key.baseUrl} onChange={(v) => setKey({ ...key, baseUrl: v })} /> : null}
          </div>
          <Button onClick={addKey} disabled={!key.key || savingKey}>{savingKey ? "Verifying…" : "Add key"}</Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Connectors (MCP)</CardTitle>
          <CardDescription>Remote MCP servers your bots can be granted tools from. Grant tools per bot on its Bot page.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {connectors.data && connectors.data.length > 0 ? (
            <ul className="divide-y rounded-md border">
              {connectors.data.map((s) => (
                <li key={s.id} className="space-y-1 p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      <span className="font-medium">{s.name}</span> <span className="text-muted-foreground">{s.url}</span>{" "}
                      <Badge variant={s.status === "active" ? "success" : "destructive"}>{s.status}</Badge> <Badge variant="outline">{AUTH_LABEL[s.authType]}</Badge>
                    </span>
                    <span className="flex gap-1">
                      {s.authType === "oauth" || s.authType === "user-oauth" ? (
                        <Button variant={s.authorized ? "ghost" : "default"} size="sm" onClick={() => authorize(s)}>
                          {s.authorized ? "Re-authorize" : "Authorize"}
                        </Button>
                      ) : null}
                      <Button variant="outline" size="sm" onClick={() => sync(s)} disabled={s.authorized === false}>Sync</Button>
                      <Button variant="ghost" size="sm" onClick={() => removeConnector(s)}>Remove</Button>
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground">{s.tools.map((t) => t.name).join(" · ") || "no tools"}</div>
                  {s.lastError ? <div className="text-xs text-destructive">{s.lastError}</div> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{connectors.loading ? "Loading…" : connectors.error ? connectors.error.message : "No connectors yet."}</p>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Name (slug)" value={mcp.name} onChange={(v) => setMcp({ ...mcp, name: v })} />
            <Field label="URL (https)" value={mcp.url} onChange={(v) => setMcp({ ...mcp, url: v })} />
            <div className="space-y-1">
              <Label htmlFor="mcp-auth">Sign-in</Label>
              <select id="mcp-auth" className="h-9 w-full rounded-md border bg-background px-2 text-sm" value={mcp.auth} onChange={(e) => setMcp({ ...mcp, auth: e.target.value as AuthChoice })}>
                {(Object.keys(AUTH_LABEL) as AuthChoice[]).map((a) => (
                  <option key={a} value={a}>{AUTH_LABEL[a]}</option>
                ))}
              </select>
            </div>
          </div>
          {mcp.auth === "bearer" ? <Field label="Bearer token" type="password" value={mcp.token} onChange={(v) => setMcp({ ...mcp, token: v })} /> : null}
          {mcp.auth === "oauth" ? <p className="text-xs text-muted-foreground">You'll sign in to the provider once; every agent granted its tools acts with that authorization.</p> : null}
          {mcp.auth === "user-oauth" ? (
            <p className="text-xs text-muted-foreground">You'll sign in once so agentdesk can list the tools. In Slack, each person connects their own account the first time an agent needs it, and the agent acts as them.</p>
          ) : null}
          <Button onClick={addConnector} disabled={!mcp.name || !mcp.url || (mcp.auth === "bearer" && !mcp.token.trim()) || savingMcp}>
            {savingMcp ? "Connecting…" : mcp.auth === "oauth" || mcp.auth === "user-oauth" ? "Add and authorize" : "Add connector"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

function Field({ label, value, onChange, type = "text" }: { label: string; value: string; onChange: (v: string) => void; type?: string }) {
  const id = React.useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} value={value} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
