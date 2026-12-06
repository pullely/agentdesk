"use client";

import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { reviewTarget } from "@/components/agents/slack-admin";

// agentdesk-slack-relay SR-3 — "Review in agentdesk" on a Slack approval
// card: the card knows the org's id, the console routes by slug.

export default function ReviewApprovalPage() {
  const params = useSearchParams();
  const router = useRouter();
  const { client } = useSession();
  const orgs = useApiQuery(["orgs"], () => wrap(async () => (await client.organizations.list()).organizations));
  const target = orgs.data ? reviewTarget(orgs.data, params?.get("org") ?? null, params?.get("agent") ?? null) : null;
  React.useEffect(() => {
    if (target) router.replace(target);
  }, [target, router]);
  if (orgs.loading || target) return <p className="p-6 text-sm text-muted-foreground">Opening the request…</p>;
  return <p className="p-6 text-sm text-muted-foreground">This request is in an organization you are not a member of, or the link is broken.</p>;
}
