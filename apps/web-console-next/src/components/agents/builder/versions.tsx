"use client";

import * as React from "react";
import type { BotConfigVersion } from "@saas/contracts/agents";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { grantCounts, modelLabel } from "./model";

const STATUS: Record<BotConfigVersion["status"], { label: string; tone: string }> = {
  published: { label: "Live", tone: "bg-success/15 text-success" },
  draft: { label: "Draft", tone: "bg-muted text-foreground" },
  superseded: { label: "Earlier", tone: "bg-muted text-muted-foreground" },
};

/**
 * Versions (CR-6, design §5; AD-18): every version, newest first. Published
 * versions are frozen; any earlier published one can go live again.
 */
export function VersionsTab({ orgId, projectId, onChanged }: { orgId: string; projectId: string; onChanged: () => void }) {
  const { client } = useSession();
  const { toast } = useToast();
  const versions = useApiQuery(["agents", "versions", orgId, projectId], () => wrap(() => client.agents.listVersions(orgId, projectId)));
  const [busy, setBusy] = React.useState<number | null>(null);
  const rollback = async (v: BotConfigVersion) => {
    if (!window.confirm(`Make v${v.version} live again? New Slack threads use it at once; threads already running keep the version they started on. Your draft is kept.`)) return;
    setBusy(v.version);
    const r = await wrap(() => client.agents.rollback(orgId, projectId, v.version));
    setBusy(null);
    if (!r.ok) return toast({ kind: "error", title: "Rollback failed", description: r.error.message });
    toast({ kind: "success", title: `v${r.data.version} is live` });
    versions.reload();
    onChanged();
  };
  const sorted = [...(versions.data ?? [])].sort((a, b) => b.version - a.version);

  return (
    <div className="space-y-3">
      <p className="text-[13px] text-muted-foreground">Published versions are frozen: instructions, model and tool grants. Roll back to make an earlier one live again.</p>
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b bg-muted text-left text-xs text-muted-foreground">
              <th className="px-3 py-2.5 font-semibold">Version</th>
              <th className="px-3 py-2.5 font-semibold">Status</th>
              <th className="px-3 py-2.5 font-semibold">Model</th>
              <th className="hidden px-3 py-2.5 font-semibold sm:table-cell">Tools</th>
              <th className="hidden px-3 py-2.5 font-semibold md:table-cell">Published</th>
              <th className="px-3 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((v) => {
              const c = grantCounts(v.toolGrants);
              return (
                <tr key={v.id} className="border-b last:border-0">
                  <td className="px-3 py-2.5 font-semibold">v{v.version}</td>
                  <td className="px-3 py-2.5">
                    <span className={cn("rounded-sm px-1.5 py-0.5 text-xs font-medium", STATUS[v.status].tone)}>{STATUS[v.status].label}</span>
                  </td>
                  <td className="px-3 py-2.5 text-muted-foreground">{modelLabel(v.modelRef)}</td>
                  <td className="hidden px-3 py-2.5 text-muted-foreground sm:table-cell">
                    {c.allow} allowed · {c.approve} ask first
                  </td>
                  <td className="hidden whitespace-nowrap px-3 py-2.5 text-muted-foreground md:table-cell">
                    {v.publishedAt ? new Date(v.publishedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–"}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    {v.status === "superseded" && v.publishedAt ? (
                      <Button size="sm" variant="outline" disabled={busy !== null} loading={busy === v.version} onClick={() => rollback(v)}>
                        Roll back
                      </Button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {sorted.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground">{versions.loading ? "Loading…" : versions.error ? versions.error.message : "No versions yet."}</p>
        ) : null}
      </div>
    </div>
  );
}
