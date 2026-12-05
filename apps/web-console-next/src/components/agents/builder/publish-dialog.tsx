"use client";

import * as React from "react";
import type { BotConfigVersion, SlackBinding, ToolGrant } from "@saas/contracts/agents";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { bindingLabel, draftChanges, grantCounts, modelLabel } from "./model";

/**
 * Publish (CR-5, design §5): what changes against the live version, where it
 * answers, its tool grants and model, then publish. The API takes no version
 * note, so there is none here (the data rule).
 */
export function PublishDialog(props: {
  orgId: string;
  projectId: string;
  name: string;
  draft: BotConfigVersion;
  published: BotConfigVersion | null;
  grants: ToolGrant[] | null;
  bindings: SlackBinding[] | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const [busy, setBusy] = React.useState(false);
  const changes = draftChanges(props.published, props.draft, props.grants);
  const counts = grantCounts(props.grants ?? []);
  const where = (props.bindings ?? []).filter((b) => b.runs === "published");

  const publish = async () => {
    setBusy(true);
    const r = await wrap(() => client.agents.publish(props.orgId, props.projectId));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "Not published", description: r.error.message });
    toast({ kind: "success", title: `${props.name} v${r.data.version} is live. New threads use it.` });
    props.onDone();
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-lg">
            Publish {props.name} v{props.draft.version}
          </DialogTitle>
          <DialogDescription>New Slack threads use this version. Threads already open keep the version they started on.</DialogDescription>
        </DialogHeader>

        <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-md border bg-muted px-4 py-3 text-[13px]">
          <dt className="text-muted-foreground">Answers</dt>
          <dd>{where.length ? where.map(bindingLabel).join(", ") : props.bindings ? "Not in Slack yet: choose where it answers first" : "…"}</dd>
          <dt className="text-muted-foreground">Tools</dt>
          <dd>
            {counts.allow} allowed · {counts.approve} ask first
          </dd>
          <dt className="text-muted-foreground">Model</dt>
          <dd>{modelLabel(props.draft.modelRef)}</dd>
        </dl>

        <div>
          <h3 className="mb-2 text-sm font-semibold">
            {props.published ? `Changes since v${props.published.version}` : "First version"}
            <span className="ml-1.5 font-normal text-muted-foreground">({changes.length})</span>
          </h3>
          <div className="max-h-[40vh] divide-y overflow-y-auto rounded-md border">
            {changes.length === 0 ? <div className="p-3 text-sm text-muted-foreground">No differences from the published version.</div> : null}
            {changes.map((c) => (
              <div key={c.what} className="grid grid-cols-[110px_minmax(0,1fr)] gap-3 p-3 text-[13px]">
                <span className="font-medium text-muted-foreground">{c.what}</span>
                <div className="min-w-0 space-y-1">
                  {props.published ? <div className="line-clamp-4 whitespace-pre-wrap break-words text-destructive line-through">{c.before}</div> : null}
                  <div className="line-clamp-6 whitespace-pre-wrap break-words text-success">{c.after}</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => props.onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={publish} loading={busy}>
            Publish v{props.draft.version}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
