"use client";

import { useParams } from "next/navigation";
import { OrgScope } from "@/components/shell/org-scope";
import { AgentsList } from "@/components/agents/agents-list";

// New agent (CR-4, design §4): the template gallery over the Agents list. The
// three-step wizard is gone; the channel is chosen in the builder.

export default function NewAgentPage() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <AgentsList orgId={org.id} orgSlug={orgSlug} startOpen />}</OrgScope>;
}
