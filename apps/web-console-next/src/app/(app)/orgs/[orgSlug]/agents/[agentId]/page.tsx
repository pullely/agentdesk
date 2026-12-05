"use client";

import { useParams } from "next/navigation";
import { OrgScope } from "@/components/shell/org-scope";
import { AgentBuilder } from "@/components/agents/builder/builder";

// agentdesk (AD-16, CR-5): the agent builder. See components/agents/builder.
export default function AgentPage() {
  const params = useParams<{ orgSlug: string; agentId: string }>();
  const orgSlug = params?.orgSlug ?? "";
  const agentId = params?.agentId ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <AgentBuilder orgId={org.id} orgSlug={orgSlug} projectId={agentId} />}</OrgScope>;
}
