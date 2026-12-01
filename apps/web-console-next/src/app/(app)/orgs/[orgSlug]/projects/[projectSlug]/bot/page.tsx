"use client";

import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import { OrgScope } from "@/components/shell/org-scope";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery, qk } from "@/lib/query";

// The old per-project Bot page (AD-7) now lives at /agents/{id} (AD-16).
export default function OldBotPage() {
  const params = useParams<{ orgSlug: string; projectSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Go orgId={org.id} orgSlug={orgSlug} projectSlug={params?.projectSlug ?? ""} />}</OrgScope>;
}

function Go({ orgId, orgSlug, projectSlug }: { orgId: string; orgSlug: string; projectSlug: string }) {
  const { client } = useSession();
  const router = useRouter();
  const projects = useApiQuery(qk.projects(orgId), () => wrap(async () => (await client.projects.list(orgId)).projects));
  const project = projects.data?.find((p) => p.slug === projectSlug);
  React.useEffect(() => {
    if (project) router.replace(`/orgs/${orgSlug}/agents/${project.id}`);
    else if (projects.data) router.replace(`/orgs/${orgSlug}/agents`);
  }, [project, projects.data, orgSlug, router]);
  return <p className="text-sm text-muted-foreground">Opening the agent…</p>;
}
