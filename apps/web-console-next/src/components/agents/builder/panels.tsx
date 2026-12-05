"use client";

import * as React from "react";
import type { AgentMcp, McpCapabilityMode, McpCapabilityName } from "@saas/contracts/agents";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { ModeSegments } from "./mode-segments";
import { approvalChange } from "../builder-mcp";

// The builder's MCP access tab and the own-Slack-app card (AD-17, AD-20), in
// the builder's section style (CR-6). Runs and Versions live in runs.tsx and
// versions.tsx.

function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return <section className={cn("rounded-lg border bg-card", className)}>{children}</section>;
}
function CardHeader({ children }: { children: React.ReactNode }) {
  return <div className="space-y-1 border-b px-5 py-3.5">{children}</div>;
}
function CardTitle({ children }: { children: React.ReactNode }) {
  return <h2 className="text-[15px] font-semibold">{children}</h2>;
}
function CardDescription({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] text-muted-foreground">{children}</p>;
}
function CardContent({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn("px-5 py-4", className)}>{children}</div>;
}

/**
 * "Give this agent its own Slack app" (AD-17, design §1b): its own @handle,
 * avatar and DMs. 1 — the manifest agentdesk generated; 2 — create the app
 * with a configuration token, or from Slack's prefilled link and paste its
 * credentials; 3 — install it in a workspace.
 */
export function OwnAppCard({ orgId, agentId }: { orgId: string; agentId: string }) {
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
              <p className="font-semibold">1 · The manifest</p>
              <p className="text-muted-foreground">agentdesk wrote it for this agent: its name, the scopes it needs, and request URLs that reach only this agent.</p>
              <div className="mt-2 flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setShowManifest(!showManifest)}>{showManifest ? "Hide" : "Show"} manifest</Button>
                <Button variant="outline" size="sm" onClick={copy}>Copy</Button>
              </div>
              {showManifest ? <pre className="mt-2 max-h-64 overflow-auto rounded-md border bg-muted p-2 text-xs">{JSON.stringify(own.data.manifest, null, 2)}</pre> : null}
            </li>
            <li>
              <p className="font-semibold">2 · Create the app</p>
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
              <p className="font-semibold">3 · Install it</p>
              <p className="text-muted-foreground">Once the app exists, Slack asks you to allow it in your workspace and brings you back here.</p>
            </li>
          </ol>
        ) : null}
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
export function McpTab({ orgId, agentId }: { orgId: string; agentId: string }) {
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
                      <span className="font-semibold">{c.label}</span>
                      <br />
                      <span className="text-xs text-muted-foreground">{c.hint}</span>
                    </span>
                    <ModeSegments label={c.label} value={data.capabilities[c.key]} onChange={(m) => void setMode(c.key, m as McpCapabilityMode)} />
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
                    <span className="font-semibold">{a.clientName ?? "A client"}</span> wants <span className="font-mono">{a.tool}</span>
                    {approvalChange(a.tool, a.input) ? (
                      // A builder change (AD-38): what approving it does, line by line.
                      <ul className="mt-1 max-w-xl rounded bg-muted p-2 font-mono text-xs">
                        {approvalChange(a.tool, a.input)!.map((line) => (
                          <li key={line} className={line.startsWith("+") ? "text-success" : line.startsWith("-") ? "text-destructive" : undefined}>{line}</li>
                        ))}
                      </ul>
                    ) : (
                      <pre className="mt-1 max-w-xl overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{JSON.stringify(a.input, null, 1)}</pre>
                    )}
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
                    <span className="font-semibold">{c.name}</span> <Badge variant="outline">{c.kind === "key" ? `key ${c.keyPrefix ?? ""}…` : "OAuth"}</Badge>{" "}
                    {c.builder ? <Badge variant="outline">can build agents</Badge> : null}{" "}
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
              <p className="font-semibold">Copy this key now — it is not shown again.</p>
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
