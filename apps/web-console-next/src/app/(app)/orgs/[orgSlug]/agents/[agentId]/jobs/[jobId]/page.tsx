"use client";

import * as React from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";

// agentdesk-agent-jobs JB-6: a job fire's console link
// (/orgs/{org}/agents/{prj}/jobs/{job}?fire={jf}) opens the agent's Jobs tab
// on that job.
export default function JobLinkPage() {
  const params = useParams<{ orgSlug: string; agentId: string; jobId: string }>();
  const search = useSearchParams();
  const router = useRouter();
  React.useEffect(() => {
    if (!params?.orgSlug || !params.agentId) return;
    const q = new URLSearchParams({ tab: "jobs", job: params.jobId ?? "" });
    const fire = search?.get("fire");
    if (fire) q.set("fire", fire);
    router.replace(`/orgs/${encodeURIComponent(params.orgSlug)}/agents/${encodeURIComponent(params.agentId)}?${q.toString()}`);
  }, [params, search, router]);
  return <p className="text-sm text-muted-foreground">Opening the job…</p>;
}
