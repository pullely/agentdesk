"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { LayoutGrid, LifeBuoy, BookOpen, Code2, Siren, Sparkles, Plus, X, Shapes } from "lucide-react";
import type { AgentTemplate } from "@saas/contracts/agents";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { agentColor, initials } from "./identity";
import {
  BLANK_TEMPLATE,
  CATEGORY_LABELS,
  galleryCategories,
  galleryTemplates,
  newAgentName,
  type TemplateCategory,
} from "./list-model";

const CATEGORY_ICONS: Record<TemplateCategory, React.ComponentType<{ className?: string }>> = {
  all: LayoutGrid,
  oncall: Siren,
  support: LifeBuoy,
  knowledge: BookOpen,
  engineering: Code2,
  other: Shapes,
};

/**
 * New agent (CR-4, design §4): a gallery over the Agents list. Categories on
 * the left; a "Describe it" box; Start from scratch; a card per template.
 * Picking one creates a draft with no channel and opens its builder, where
 * "Where it answers" is chosen. The describe box starts from the blank
 * template and saves the text as the agent's description (no model call).
 */
export function NewAgentGallery({
  orgId,
  orgSlug,
  open,
  onOpenChange,
}: {
  orgId: string;
  orgSlug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const router = useRouter();
  const templates = useApiQuery(["agents", "templates", orgId], () => wrap(() => client.agents.listTemplates(orgId)), {
    enabled: open,
  });
  const [category, setCategory] = React.useState<TemplateCategory>("all");
  const [describe, setDescribe] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);

  const list = templates.data ?? [];
  const blank = list.find((t) => t.id === BLANK_TEMPLATE);

  const create = async (template: AgentTemplate | undefined, description?: string) => {
    const key = template?.id ?? BLANK_TEMPLATE;
    setBusy(key);
    const r = await wrap(() =>
      client.agents.createAgent(orgId, { name: newAgentName(template), template: template?.id ?? BLANK_TEMPLATE }),
    );
    if (!r.ok) {
      setBusy(null);
      return toast({ kind: "error", title: "The agent was not created", description: r.error.message });
    }
    if (description) {
      const p = await wrap(() => client.agents.updateProfile(orgId, r.data.id, { description }));
      if (!p.ok) toast({ kind: "error", title: "Created, but the description was not saved", description: p.error.message });
    }
    toast({ kind: "success", title: "Draft created. Try it in the test pane." });
    router.push(`/orgs/${orgSlug}/agents/${r.data.id}`);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-fade-in" />
        <DialogPrimitive.Content
          className="fixed left-1/2 top-1/2 z-50 grid -translate-x-1/2 -translate-y-1/2 h-[min(720px,calc(100dvh-32px))] w-[min(1080px,calc(100vw-32px))] grid-cols-1 overflow-hidden rounded-lg border bg-card shadow-lg data-[state=open]:animate-dialog-in md:grid-cols-[240px_minmax(0,1fr)]"
          aria-describedby={undefined}
        >
          <aside className="hidden flex-col gap-1 overflow-y-auto border-r bg-muted p-4 md:flex">
            <DialogPrimitive.Title className="mb-2 text-lg font-semibold">New agent</DialogPrimitive.Title>
            {galleryCategories(list).map(({ id, count }) => {
              const Icon = CATEGORY_ICONS[id];
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setCategory(id)}
                  className={cn(
                    "flex items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                    category === id
                      ? "bg-card font-medium text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))]"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" />
                  <span className="flex-1">{CATEGORY_LABELS[id]}</span>
                  <span className="text-xs">{count}</span>
                </button>
              );
            })}
            <div className="flex-1" />
            <p className="text-[13px] text-muted-foreground">Every agent starts as a draft. Nothing reaches Slack until you publish.</p>
          </aside>

          <div className="flex min-h-0 flex-col">
            <div className="relative grid gap-3 border-b p-5">
              <DialogPrimitive.Close
                aria-label="Close"
                className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </DialogPrimitive.Close>
              <h3 className="pr-10 text-base font-semibold">Describe it, or start from a template</h3>
              <form
                className="flex items-start gap-2 rounded-md border border-input bg-background p-2 pl-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = describe.trim();
                  if (text) void create(blank, text.slice(0, 280));
                }}
              >
                <Sparkles className="mt-1.5 h-4 w-4 shrink-0 text-primary" />
                <textarea
                  id="new-agent-describe"
                  value={describe}
                  onChange={(e) => setDescribe(e.target.value)}
                  rows={2}
                  maxLength={280}
                  placeholder="An agent that watches #deploys and says when a Worker's error rate jumps after a release…"
                  className="min-h-[44px] flex-1 resize-none bg-transparent text-[15px] outline-none placeholder:text-muted-foreground"
                />
                <Button type="submit" size="sm" disabled={!describe.trim() || !!busy} loading={busy === BLANK_TEMPLATE && !!describe.trim()}>
                  Create draft
                </Button>
              </form>
            </div>

            <div className="grid flex-1 auto-rows-min grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3 overflow-y-auto p-5">
              <button
                type="button"
                disabled={!!busy}
                onClick={() => void create(blank)}
                className="flex flex-col items-start justify-center gap-2 rounded-lg border border-dashed p-4 text-left transition-colors hover:border-primary disabled:opacity-60"
              >
                <Plus className="h-5 w-5 text-primary" />
                <span className="font-semibold">Start from scratch</span>
                <span className="text-[13px] text-muted-foreground">Your own instructions and tools.</span>
              </button>
              {galleryTemplates(list, category).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  disabled={!!busy}
                  onClick={() => void create(t)}
                  className="flex flex-col gap-2 rounded-lg border bg-card p-4 text-left transition-colors hover:border-primary disabled:opacity-60"
                >
                  <span className="flex items-center gap-2.5">
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-[13px] font-semibold text-white"
                      style={{ background: agentColor(t.id) }}
                    >
                      {initials(t.name)}
                    </span>
                    <span className="font-semibold">{t.name}</span>
                  </span>
                  <span className="flex-1 text-[13px] text-muted-foreground">{t.description}</span>
                  <span className="text-xs text-muted-foreground">{busy === t.id ? "Creating…" : t.tools}</span>
                </button>
              ))}
              {templates.loading ? <p className="text-sm text-muted-foreground">Loading templates…</p> : null}
              {templates.error ? <p className="text-sm text-destructive">{templates.error.message}</p> : null}
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
