"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { canAllow, consentBody } from "@/components/agents/builder-mcp";

// agentdesk (AD-21) — an MCP client (Claude Code, Cursor, …) asks to act as
// your agents. You pick the organization and the agents; "all agents I can
// access" is off unless you turn it on. Agents you cannot act as are shown
// but cannot be picked. The client never sees more than you can.

export default function McpAuthorizePage() {
  const params = useSearchParams();
  const requestId = params?.get("request") ?? "";
  const { client } = useSession();
  const orgs = useApiQuery(["orgs"], () => wrap(async () => (await client.organizations.list()).organizations));
  const [orgId, setOrgId] = React.useState("");
  React.useEffect(() => {
    if (!orgId && orgs.data?.[0]) setOrgId(orgs.data[0].id);
  }, [orgs.data, orgId]);
  const consent = useApiQuery(["mcp-consent", orgId, requestId], () => wrap(() => client.agents.getMcpConsent(orgId, requestId)), { enabled: Boolean(orgId && requestId) });
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [all, setAll] = React.useState(false);
  const [builder, setBuilder] = React.useState(false);
  const [createFreely, setCreateFreely] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    const r = await wrap(() => client.agents.decideMcpConsent(orgId, requestId, approve ? consentBody(picked, all, builder, createFreely) : { approve: false }));
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    window.location.assign(r.data.redirectTo);
  };

  if (!requestId) return <p className="p-6 text-sm text-muted-foreground">Nothing to authorize. Start from your MCP client.</p>;
  const data = consent.data;
  return (
    <div className="mx-auto w-full max-w-xl space-y-4 p-4">
      <Card>
        <CardHeader>
          <CardTitle>{data ? `${data.client.name} wants to act as your agents` : "Connect an MCP client"}</CardTitle>
          <CardDescription>
            {data ? `It will return to ${data.client.redirectHost}. ` : ""}It can do only what each agent allows on its MCP tab, only where the agent is present in Slack, and never more than you can.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {orgs.data && orgs.data.length > 1 ? (
            <label className="block space-y-1">
              <span className="font-bold">Organization</span>
              <select className="h-9 w-full rounded-md border bg-background px-2" value={orgId} onChange={(e) => (setOrgId(e.target.value), setPicked(new Set()))}>
                {orgs.data.map((o) => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </label>
          ) : null}
          {consent.error ? <p className="text-destructive">{consent.error.message}</p> : null}
          {data ? (
            <>
              <ul className="divide-y rounded-md border">
                {data.agents.length === 0 ? <li className="p-3 text-muted-foreground">No agents in this organization yet.</li> : null}
                {data.agents.map((a) => (
                  <li key={a.id} className={`flex items-center gap-3 p-3 ${a.canAct ? "" : "opacity-50"}`}>
                    <input
                      type="checkbox"
                      disabled={!a.canAct || all}
                      checked={all ? a.canAct : picked.has(a.id)}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(a.id);
                        else next.delete(a.id);
                        setPicked(next);
                      }}
                    />
                    <span className="flex-1 font-bold">{a.name}</span>
                    {a.canAct ? null : <Badge variant="outline">view only</Badge>}
                  </li>
                ))}
              </ul>
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
                <span>
                  <span className="font-bold">All agents I can access, including future ones</span>
                  <br />
                  <span className="text-xs text-muted-foreground">Off unless you need it. Agents you lose access to drop off at once.</span>
                </span>
              </label>
              {data.builderAvailable ? (
                <label className="flex items-start gap-2 rounded-md border p-3">
                  <input type="checkbox" checked={builder} onChange={(e) => setBuilder(e.target.checked)} />
                  <span>
                    <span className="font-bold">Also let it create and edit agents for you</span>
                    <br />
                    <span className="text-xs text-muted-foreground">
                      It can ask to create agents, change their drafts and try them in the playground. Creating an agent and changing its tools or channels wait for approval by you or an org admin, here or in Slack. It can never publish, delete or see secrets: publishing stays with you, here in the console.
                    </span>
                  </span>
                </label>
              ) : null}
              {data.builderAvailable && builder ? (
                <label className="flex items-start gap-2 rounded-md border p-3">
                  <input type="checkbox" checked={createFreely} onChange={(e) => setCreateFreely(e.target.checked)} />
                  <span>
                    <span className="font-bold">Let it create agents without asking</span>
                    <br />
                    <span className="text-xs text-muted-foreground">Org admins only; ignored otherwise. New agents are still drafts with no tools and no channels.</span>
                  </span>
                </label>
              ) : null}
              {error ? <p className="text-destructive">{error}</p> : null}
              <div className="flex gap-2">
                <Button onClick={() => decide(true)} disabled={busy || !canAllow(picked.size, all, builder)}>{busy ? "Connecting…" : "Allow"}</Button>
                <Button variant="ghost" onClick={() => decide(false)} disabled={busy}>Deny</Button>
              </div>
            </>
          ) : consent.loading || orgs.loading ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
