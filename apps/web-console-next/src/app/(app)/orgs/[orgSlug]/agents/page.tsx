"use client";

import { useParams } from "next/navigation";
import { OrgScope } from "@/components/shell/org-scope";
import { AgentsList } from "@/components/agents/agents-list";

// agentdesk — the home of the product: every agent in the org (CR-4).

export default function AgentsHome() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <AgentsList orgId={org.id} orgSlug={orgSlug} />}</OrgScope>;
}
