"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { CreateAgentRequest } from "@saas/contracts/agents";
import { OrgScope } from "@/components/shell/org-scope";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/toast";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";

// agentdesk (AD-16) — New agent: a template, a name, where it answers.

export default function NewAgentPage() {
  const params = useParams<{ orgSlug: string }>();
  const orgSlug = params?.orgSlug ?? "";
  return <OrgScope slug={orgSlug}>{(org) => <Wizard orgId={org.id} orgSlug={orgSlug} />}</OrgScope>;
}

type Trigger = "mention" | "dm" | "all" | "later";

const TRIGGERS: { id: Trigger; label: string; hint: string }[] = [
  { id: "mention", label: "When someone @mentions it", hint: "in a channel you pick" },
  { id: "dm", label: "In direct messages", hint: "one person at a time" },
  { id: "all", label: "Every message in a channel", hint: "best for a dedicated channel" },
  { id: "later", label: "Decide later", hint: "test it first, add a channel after" },
];

function Wizard({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const router = useRouter();
  const templates = useApiQuery(["agents", "templates", orgId], () => wrap(() => client.agents.listTemplates(orgId)));
  const slack = useApiQuery(["agents", "slack", orgId], () => wrap(() => client.agents.listSlackInstallations(orgId)));
  const team = (slack.data ?? []).find((i) => i.status === "active") ?? null;

  const [step, setStep] = React.useState(1);
  const [template, setTemplate] = React.useState("sre");
  const [name, setName] = React.useState("On-call copilot");
  const [trigger, setTrigger] = React.useState<Trigger>("mention");
  const [channelId, setChannelId] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const create = async () => {
    setBusy(true);
    const body: CreateAgentRequest = { name: name.trim(), template };
    if (team && trigger !== "later") {
      body.channel = { teamId: team.teamId, trigger, ...(trigger === "dm" ? {} : { channelId: channelId.trim() }) };
    }
    const r = await wrap(() => client.agents.createAgent(orgId, body));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "The agent was not created", description: r.error.message });
    toast({ kind: "success", title: "Draft created — try it in the test chat." });
    router.push(`/orgs/${orgSlug}/agents/${r.data.id}`);
  };

  const titles = ["What will this agent do?", "Name it and choose where it answers", "Ready to create"];
  const tpl = (templates.data ?? []).find((t) => t.id === template);
  const canNext = step === 1 ? Boolean(tpl) : step === 2 ? name.trim().length > 0 && (trigger === "dm" || trigger === "later" || !team || /^[CG][A-Z0-9]{4,}$/.test(channelId.trim())) : true;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <Link href={`/orgs/${orgSlug}/agents`} className="text-sm font-bold text-muted-foreground hover:text-foreground">
        ← Agents
      </Link>
      <div>
        <div className="text-sm font-bold text-muted-foreground">Step {step} of 3</div>
        <h1 className="mt-1 text-3xl font-black tracking-tight">{titles[step - 1]}</h1>
      </div>

      {step === 1 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(templates.data ?? []).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTemplate(t.id);
                setName(t.id === "blank" ? "New agent" : t.name);
              }}
              className={`rounded-xl border bg-card p-4 text-left transition-colors hover:border-primary ${t.id === template ? "border-2 border-primary bg-primary/5" : ""}`}
            >
              <div className="text-base font-black">{t.name}</div>
              <div className="mt-1 text-sm text-muted-foreground">{t.description}</div>
              <div className="mt-2 text-xs font-bold">{t.tools}</div>
            </button>
          ))}
          {templates.loading ? <p className="text-sm text-muted-foreground">Loading templates…</p> : null}
        </div>
      ) : null}

      {step === 2 ? (
        <Card>
          <CardContent className="space-y-5 p-6">
            <div className="space-y-1.5">
              <Label htmlFor="agent-name">Name in Slack</Label>
              <Input id="agent-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            </div>
            <fieldset className="space-y-2">
              <legend className="text-sm font-bold">Where it answers</legend>
              {!team ? <p className="text-sm text-muted-foreground">Connect Slack on the Connections page to choose a channel. You can test the agent now and add one later.</p> : null}
              {TRIGGERS.map((t) => (
                <label key={t.id} className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border p-3 ${trigger === t.id ? "border-2 border-primary" : ""}`}>
                  <span className="flex items-center gap-3">
                    <input type="radio" name="trigger" checked={trigger === t.id} onChange={() => setTrigger(t.id)} disabled={!team && t.id !== "later"} />
                    <span className="text-sm font-bold">{t.label}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground">{t.hint}</span>
                </label>
              ))}
              {team && (trigger === "mention" || trigger === "all") ? (
                <div className="space-y-1.5 pt-1">
                  <Label htmlFor="channel-id">Channel ID in {team.teamName ?? team.teamId}</Label>
                  <Input id="channel-id" placeholder="C0123ABCD" value={channelId} onChange={(e) => setChannelId(e.target.value)} />
                  <p className="text-xs text-muted-foreground">In Slack: open the channel → its name → the ID at the bottom. Invite @agentdesk to the channel.</p>
                </div>
              ) : null}
            </fieldset>
          </CardContent>
        </Card>
      ) : null}

      {step === 3 ? (
        <Card>
          <CardContent className="grid grid-cols-1 gap-4 p-6 sm:grid-cols-2">
            <Field label="Agent" value={name} />
            <Field label="Starts from" value={tpl?.name ?? template} />
            <Field label="Answers" value={TRIGGERS.find((t) => t.id === trigger)?.label ?? ""} />
            <Field label="Model" value="Workers AI · Kimi K2.6 (included)" />
            <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground sm:col-span-2">It starts as a draft. Try it in the test chat, then publish — nothing reaches Slack until you do.</p>
          </CardContent>
        </Card>
      ) : null}

      <div className="flex justify-between">
        <Button variant="outline" onClick={() => (step === 1 ? router.push(`/orgs/${orgSlug}/agents`) : setStep(step - 1))}>
          {step === 1 ? "Cancel" : "Back"}
        </Button>
        <Button onClick={() => (step === 3 ? void create() : setStep(step + 1))} disabled={!canNext || busy}>
          {step === 3 ? (busy ? "Creating…" : "Create draft") : "Continue"}
        </Button>
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[13px] text-muted-foreground">{label}</div>
      <div className="mt-1 font-bold">{value}</div>
    </div>
  );
}
