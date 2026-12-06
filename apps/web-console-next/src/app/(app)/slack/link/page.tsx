"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { linkTicket } from "@/components/agents/slack-admin";

// agentdesk-slack-relay SR-2 — someone typed `/agent link` in Slack (or clicked
// an approval before linking) and opened the one-time link here, signed in.
// Confirming links that Slack user to the person signed in.

export default function SlackLinkPage() {
  const params = useSearchParams();
  const ticket = linkTicket(params?.get("t"));
  const { client } = useSession();
  const peek = useApiQuery(["slack-link", ticket], () => wrap(() => client.agents.peekSlackLink(ticket!)), { enabled: Boolean(ticket) });
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const r = await wrap(() => client.agents.claimSlackLink(ticket!));
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setDone(r.data.invitedToManagementChannel ? "Linked. You were added to the management channel in Slack." : "Linked. Your clicks in Slack now count as you.");
  };

  if (!ticket) return <p className="p-6 text-sm text-muted-foreground">This link is not valid. In Slack, type /agent link for a new one.</p>;
  const t = peek.data;
  return (
    <div className="mx-auto w-full max-w-xl space-y-4 p-4">
      <Card>
        <CardHeader>
          <CardTitle>Link your Slack account</CardTitle>
          <CardDescription>
            {t ? `Slack user ${t.slackUserId} in ${t.teamName ?? t.teamId} will be linked to you. Approvals you click in Slack will then count as yours.` : peek.loading ? "Checking the link…" : (peek.error?.message ?? "")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {done ? <p className="font-medium">{done}</p> : null}
          {error ? <p className="text-destructive">{error}</p> : null}
          {t && !done ? (
            <Button onClick={confirm} disabled={busy}>
              {busy ? "Linking…" : "Link this Slack account to me"}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
