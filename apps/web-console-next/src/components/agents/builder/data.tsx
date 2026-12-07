"use client";

import * as React from "react";
import Link from "next/link";
import type { DatastoreChange, DatastoreListedStore, DatastoreShare } from "@saas/sdk";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/cn";
import { wrap } from "@/lib/api";
import { useApiQuery } from "@/lib/query";
import { useSession } from "@/lib/session";
import {
  STORE_NAME,
  changeLine,
  checkKey,
  conflictOf,
  dataControls,
  editorText,
  exportFileName,
  parseEditor,
  parseSchemaEditor,
  saveVersion,
  schemaCheckLine,
  schemaErrorsOf,
  schemaText,
  shareCandidates,
  toNdjson,
  usageFraction,
  usageLine,
  valuePreview,
  writerLabel,
  type ItemRow,
} from "./data-model";

// agentdesk-agent-datastore DS-8 — the Data tab (design §8): the agent's
// stores against the plan, the items of one with a prefix search and paging,
// a JSON editor that saves with If-Match and shows a conflict, delete,
// NDJSON export, the store's shares and its recent changes. Stores other
// agents shared with this one are listed and open read-only. A viewer sees
// everything and changes nothing.

const PAGE = 50;

export function DataTab({ orgId, orgSlug, projectId, agentName }: { orgId: string; orgSlug: string; projectId: string; agentName: string }) {
  const { client } = useSession();
  const { toast } = useToast();
  const overview = useApiQuery(["agents", "datastore", orgId, projectId], () => wrap(() => client.datastore.storesOverview(orgId, projectId)));
  const [selected, setSelected] = React.useState<string | null>(null);
  const [newStore, setNewStore] = React.useState("");

  const stores = overview.data?.stores ?? [];
  const canWrite = overview.data?.canWrite ?? false;
  const current = stores.find((s) => key(s) === selected) ?? null;
  const top = dataControls(canWrite, null);
  React.useEffect(() => {
    if (!selected && stores.length) setSelected(key(stores[0]!));
  }, [selected, stores]);

  const create = async () => {
    const name = newStore.trim();
    if (!STORE_NAME.test(name)) return toast({ kind: "error", title: "Not a store name", description: "A lowercase letter, then lowercase letters, digits, _ or - (up to 40)." });
    const r = await wrap(() => client.datastore.createStore(orgId, projectId, { name }));
    if (!r.ok) return toast({ kind: "error", title: "Store not created", description: r.error.message });
    setNewStore("");
    setSelected(name);
    overview.reload();
  };

  return (
    <div className="grid gap-4 md:grid-cols-[240px_minmax(0,1fr)]">
      <Card className="self-start">
        <CardHeader>
          <CardTitle>Datastore</CardTitle>
          <CardDescription>{overview.data ? usageLine(stores, overview.data.limits) : overview.loading ? "Loading…" : overview.error?.message}</CardDescription>
          {overview.data ? <UsageBar fraction={usageFraction(stores, overview.data.limits)} /> : null}
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {stores.length ? (
            <ul className="-mx-2 flex gap-1 overflow-x-auto md:mx-0 md:flex-col md:overflow-visible" aria-label="Stores">
              {stores.map((s) => (
                <li key={key(s)}>
                  <button
                    type="button"
                    onClick={() => setSelected(key(s))}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-md px-2 py-1.5 text-left",
                      key(s) === selected ? "bg-muted font-medium" : "hover:bg-muted/60",
                    )}
                  >
                    <span className="truncate font-mono">{s.name}</span>
                    <span className="text-xs text-muted-foreground">{s.access === "own" ? s.itemCount : `${s.owner.name} · ${s.access}`}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : overview.data ? (
            <p className="text-muted-foreground">No stores yet. The agent makes one the first time it saves a value; you can make one here.</p>
          ) : null}
          {top.createStore ? (
            <div className="flex gap-2">
              <Input aria-label="New store name" placeholder="new store, e.g. notes" value={newStore} onChange={(e) => setNewStore(e.target.value)} />
              <Button size="sm" onClick={create} disabled={!newStore.trim()}>
                Add
              </Button>
            </div>
          ) : overview.data ? (
            <p className="text-xs text-muted-foreground">You can read this agent&apos;s data. Changing it needs the developer role or above.</p>
          ) : null}
        </CardContent>
      </Card>

      {current ? (
        current.access === "own" ? (
          <OwnStore
            key={current.name}
            orgId={orgId}
            projectId={projectId}
            agentName={agentName}
            store={current}
            canWrite={canWrite}
            onChanged={overview.reload}
            onDeleted={() => {
              setSelected(null);
              overview.reload();
            }}
          />
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="font-mono">{current.name}</CardTitle>
              <CardDescription>
                Shared with this agent by <span className="font-medium">{current.owner.name}</span> ({current.access === "write" ? "read and write" : "read only"}). The agent reaches it with
                its store tools by passing <span className="font-mono">agent: {current.owner.id}</span>.
              </CardDescription>
            </CardHeader>
            <CardContent className="text-sm">
              <Link className="underline" href={`/orgs/${orgSlug}/agents/${current.owner.id}?tab=data`}>
                Open it on {current.owner.name}&apos;s page
              </Link>
            </CardContent>
          </Card>
        )
      ) : null}
    </div>
  );
}

const key = (s: DatastoreListedStore) => (s.access === "own" ? s.name : `${s.owner.id}/${s.name}`);

function UsageBar({ fraction }: { fraction: number | null }) {
  if (fraction === null) return null;
  return (
    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted" role="meter" aria-label="Use of the plan's datastore limits" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
      <div className={cn("h-full rounded-full", fraction > 0.9 ? "bg-destructive" : "bg-primary")} style={{ width: `${Math.max(2, fraction * 100)}%` }} />
    </div>
  );
}

function OwnStore({
  orgId,
  projectId,
  agentName,
  store,
  canWrite,
  onChanged,
  onDeleted,
}: {
  orgId: string;
  projectId: string;
  agentName: string;
  store: Extract<DatastoreListedStore, { access: "own" }>;
  canWrite: boolean;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const can = dataControls(canWrite, store);
  const [prefix, setPrefix] = React.useState("");
  const [items, setItems] = React.useState<ItemRow[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [open, setOpen] = React.useState<ItemRow | "new" | null>(null);

  const load = React.useCallback(
    async (more: boolean) => {
      setLoading(true);
      const r = await wrap(() => client.datastore.listPage(orgId, projectId, store.name, { limit: PAGE, ...(prefix ? { prefix } : {}), ...(more && cursor ? { cursor } : {}) }));
      setLoading(false);
      if (!r.ok) return toast({ kind: "error", title: "Items not loaded", description: r.error.message });
      setItems((old) => (more ? [...old, ...(r.data.items as ItemRow[])] : (r.data.items as ItemRow[])));
      setCursor(r.data.cursor);
    },
    [client, orgId, projectId, store.name, prefix, cursor],
  );
  React.useEffect(() => {
    void load(false);
    // Reload on a new search only.
  }, [store.name, prefix]);

  const exportAll = async () => {
    const r = await wrap(async () => {
      const all: ItemRow[] = [];
      for await (const i of client.datastore.export(orgId, projectId, store.name)) all.push(i as ItemRow);
      return all;
    });
    if (!r.ok) return toast({ kind: "error", title: "Export failed", description: r.error.message });
    const url = URL.createObjectURL(new Blob([toNdjson(r.data)], { type: "application/x-ndjson" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = exportFileName(agentName, store.name);
    a.click();
    URL.revokeObjectURL(url);
  };

  const removeStore = async () => {
    if (!window.confirm(`Delete the store "${store.name}" and every item in it? The agent loses what it remembered there.`)) return;
    const r = await wrap(() => client.datastore.deleteStore(orgId, projectId, store.name));
    if (!r.ok) return toast({ kind: "error", title: "Not deleted", description: r.error.message });
    toast({ kind: "success", title: `Deleted ${store.name}` });
    onDeleted();
  };

  return (
    <div className="min-w-0 space-y-4">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="font-mono">{store.name}</CardTitle>
            <CardDescription>{store.description ?? `${store.itemCount.toLocaleString("en-US")} items`}</CardDescription>
          </div>
          <div className="flex gap-2">
            {can.editItems ? (
              <Button size="sm" onClick={() => setOpen("new")}>
                New item
              </Button>
            ) : null}
            {can.export ? (
              <Button size="sm" variant="outline" onClick={exportAll}>
                Export NDJSON
              </Button>
            ) : null}
            {can.deleteStore ? (
              <Button size="sm" variant="ghost" onClick={removeStore}>
                Delete store
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <Input aria-label="Search by key prefix" placeholder="Key starts with…" value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          {open ? (
            <ItemEditor
              orgId={orgId}
              projectId={projectId}
              store={store.name}
              opened={open === "new" ? null : open}
              canEdit={can.editItems}
              onClose={() => setOpen(null)}
              onSaved={(item) => {
                setOpen(item);
                void load(false);
                onChanged();
              }}
              onDeleted={() => {
                setOpen(null);
                void load(false);
                onChanged();
              }}
            />
          ) : null}
          {items.length ? (
            <ul className="divide-y rounded-md border">
              {items.map((i) => (
                <li key={i.key}>
                  <button type="button" onClick={() => setOpen(i)} className="grid w-full gap-1 p-2 text-left hover:bg-muted/60 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto]">
                    <span className="truncate font-mono">{i.key}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{valuePreview(i.value)}</span>
                    <span className="text-xs text-muted-foreground">
                      v{i.version} · {writerLabel(i.updatedBy)} · {new Date(i.updatedAt).toLocaleString()}
                      {i.expiresAt ? ` · expires ${new Date(i.expiresAt).toLocaleString()}` : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{loading ? "Loading…" : prefix ? "No keys start with that." : "No items yet."}</p>
          )}
          {cursor ? (
            <Button size="sm" variant="outline" onClick={() => load(true)} disabled={loading}>
              {loading ? "Loading…" : "Load more"}
            </Button>
          ) : null}
        </CardContent>
      </Card>
      <SchemaCard orgId={orgId} projectId={projectId} store={store} canEdit={can.editItems} onSaved={onChanged} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Shares orgId={orgId} projectId={projectId} store={store.name} canShare={can.share} />
        <RecentChanges orgId={orgId} projectId={projectId} store={store.name} />
      </div>
    </div>
  );
}

function ItemEditor({
  orgId,
  projectId,
  store,
  opened,
  canEdit,
  onClose,
  onSaved,
  onDeleted,
}: {
  orgId: string;
  projectId: string;
  store: string;
  opened: ItemRow | null;
  canEdit: boolean;
  onClose: () => void;
  onSaved: (item: ItemRow) => void;
  onDeleted: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const [itemKey, setItemKey] = React.useState(opened?.key ?? "");
  const [text, setText] = React.useState(opened ? editorText(opened.value) : "{\n  \n}");
  const [conflict, setConflict] = React.useState<{ version: number; value: unknown } | null>(null);
  const [schemaErrors, setSchemaErrors] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const parsed = parseEditor(text);

  const save = async () => {
    const bad = checkKey(itemKey);
    if (bad) return toast({ kind: "error", title: bad });
    if (!parsed.ok) return toast({ kind: "error", title: "Not saved", description: parsed.error });
    setBusy(true);
    const r = await wrap(() => client.datastore.put(orgId, projectId, store, itemKey, parsed.value, { ifVersion: saveVersion(opened) }));
    setBusy(false);
    if (!r.ok) {
      const c = conflictOf(r.error);
      if (c) return setConflict(c);
      const bad = schemaErrorsOf(r.error);
      if (bad) return setSchemaErrors(bad);
      return toast({ kind: "error", title: "Not saved", description: r.error.message });
    }
    setConflict(null);
    setSchemaErrors(null);
    toast({ kind: "success", title: `Saved ${itemKey} (v${r.data.item.version})` });
    onSaved(r.data.item as ItemRow);
  };

  const remove = async () => {
    if (!opened || !window.confirm(`Delete "${opened.key}"?`)) return;
    const r = await wrap(() => client.datastore.delete(orgId, projectId, store, opened.key, { ifVersion: opened.version }));
    if (!r.ok) {
      const c = conflictOf(r.error);
      if (c) return setConflict(c);
      return toast({ kind: "error", title: "Not deleted", description: r.error.message });
    }
    onDeleted();
  };

  const reload = async () => {
    const r = await wrap(() => client.datastore.get(orgId, projectId, store, itemKey));
    if (!r.ok) return toast({ kind: "error", title: "Not reloaded", description: r.error.message });
    setConflict(null);
    onSaved(r.data as ItemRow);
    setText(editorText(r.data.value));
  };

  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {opened ? (
          <span className="font-mono font-medium">
            {opened.key} <Badge variant="outline">v{opened.version}</Badge>
          </span>
        ) : (
          <Input aria-label="Key" className="max-w-sm font-mono" placeholder="key, e.g. release_day" value={itemKey} onChange={(e) => setItemKey(e.target.value)} />
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <textarea
        aria-label="Value (JSON)"
        className="min-h-[160px] w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
        value={text}
        onChange={(e) => setText(e.target.value)}
        readOnly={!canEdit}
        spellCheck={false}
      />
      {!parsed.ok && canEdit ? <p className="text-xs text-destructive">{parsed.error}</p> : null}
      {schemaErrors ? (
        <div className="rounded-md border border-destructive p-2 text-xs" role="alert">
          <p className="font-medium">Not saved: the value does not fit this store&apos;s schema.</p>
          <ul className="mt-1 list-disc pl-4 font-mono">
            {schemaErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {conflict ? (
        <div className="space-y-2 rounded-md border border-destructive p-2 text-xs">
          <p className="font-medium">
            {conflict.value === undefined ? "Someone changed this item since you opened it." : `Changed since you opened it: it is now at version ${conflict.version}.`} Your edit is not saved.
          </p>
          {conflict.value !== undefined ? <pre className="max-h-40 overflow-auto rounded bg-muted p-2">{editorText(conflict.value)}</pre> : null}
          <Button size="sm" variant="outline" onClick={reload}>
            Reload theirs
          </Button>
        </div>
      ) : null}
      {canEdit ? (
        <div className="flex gap-2">
          <Button size="sm" onClick={save} disabled={busy || !parsed.ok}>
            {busy ? "Saving…" : "Save"}
          </Button>
          {opened ? (
            <Button size="sm" variant="ghost" onClick={remove}>
              Delete
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SchemaCard({
  orgId,
  projectId,
  store,
  canEdit,
  onSaved,
}: {
  orgId: string;
  projectId: string;
  store: Extract<DatastoreListedStore, { access: "own" }>;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const { client } = useSession();
  const { toast } = useToast();
  const [text, setText] = React.useState(() => schemaText(store.schema));
  const [check, setCheck] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const parsed = parseSchemaEditor(text);
  const has = store.schema !== null && store.schema !== undefined;

  const save = async () => {
    if (!parsed.ok) return;
    setBusy(true);
    const r = await wrap(() => client.datastore.updateStore(orgId, projectId, store.name, { schema: parsed.value }));
    setBusy(false);
    if (!r.ok) return toast({ kind: "error", title: "Schema not saved", description: r.error.message });
    setCheck(parsed.value === null ? "Schema removed: any JSON value is accepted." : schemaCheckLine(r.data.schemaCheck));
    toast({ kind: "success", title: parsed.value === null ? "Schema removed" : "Schema saved" });
    onSaved();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Schema</CardTitle>
        <CardDescription>
          {has ? "Every put and update to this store must fit this JSON Schema (draft 2020-12), checked after the merge." : "Any JSON value is accepted. Add a JSON Schema (draft 2020-12, up to 16 KB) to check every write."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {canEdit || has ? (
          <textarea
            aria-label="Store schema (JSON Schema)"
            className="min-h-[120px] w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
            placeholder='{ "type": "object", "required": ["day"], "properties": { "day": { "type": "string" } } }'
            value={text}
            onChange={(e) => setText(e.target.value)}
            readOnly={!canEdit}
            spellCheck={false}
          />
        ) : null}
        {!parsed.ok && canEdit ? <p className="text-xs text-destructive">{parsed.error}</p> : null}
        {check ? <p className="text-xs text-muted-foreground">{check}</p> : null}
        {canEdit ? (
          <Button size="sm" onClick={save} disabled={busy || !parsed.ok}>
            {busy ? "Checking…" : parsed.ok && parsed.value === null ? (has ? "Remove schema" : "Save") : "Save schema"}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Shares({ orgId, projectId, store, canShare }: { orgId: string; projectId: string; store: string; canShare: boolean }) {
  const { client } = useSession();
  const { toast } = useToast();
  // Listing shares is bot.config.write too: a viewer sees none of this card's rows.
  const shares = useApiQuery(["agents", "datastore", "shares", orgId, projectId, store], () => wrap(() => client.datastore.shares(orgId, projectId, store)), { enabled: canShare });
  const agents = useApiQuery(["agents", "list", orgId], () => wrap(() => client.agents.listAgents(orgId)), { enabled: canShare });
  const [grantee, setGrantee] = React.useState("");
  const [access, setAccess] = React.useState<"read" | "write">("read");
  const list: DatastoreShare[] = shares.data ?? [];
  const names = Object.fromEntries((agents.data ?? []).map((a) => [a.id, a.name]));
  const candidates = shareCandidates(agents.data ?? [], projectId, list);

  const add = async () => {
    if (!grantee) return;
    const r = await wrap(() => client.datastore.share(orgId, projectId, store, grantee, access));
    if (!r.ok) return toast({ kind: "error", title: "Not shared", description: r.error.message });
    setGrantee("");
    shares.reload();
  };
  const revoke = async (agent: string) => {
    const r = await wrap(() => client.datastore.unshare(orgId, projectId, store, agent));
    if (!r.ok) return toast({ kind: "error", title: "Not revoked", description: r.error.message });
    shares.reload();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared with</CardTitle>
        <CardDescription>Other agents of this organization that may read (or change) this store. They never delete it or share it on.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {!canShare ? (
          <p className="text-muted-foreground">Sharing needs the developer role or above.</p>
        ) : list.length ? (
          <ul className="divide-y rounded-md border">
            {list.map((s) => (
              <li key={s.agent} className="flex items-center justify-between gap-2 p-2">
                <span>
                  {names[s.agent] ?? s.agent} <Badge variant="outline">{s.access}</Badge>
                </span>
                <Button size="sm" variant="ghost" onClick={() => revoke(s.agent)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">Not shared.</p>
        )}
        {canShare && candidates.length ? (
          <div className="flex flex-wrap gap-2">
            <select aria-label="Agent to share with" className="h-9 rounded-md border border-input bg-background px-2" value={grantee} onChange={(e) => setGrantee(e.target.value)}>
              <option value="">Share with…</option>
              {candidates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <select aria-label="Access" className="h-9 rounded-md border border-input bg-background px-2" value={access} onChange={(e) => setAccess(e.target.value as "read" | "write")}>
              <option value="read">Read</option>
              <option value="write">Read and write</option>
            </select>
            <Button size="sm" onClick={add} disabled={!grantee}>
              Share
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function RecentChanges({ orgId, projectId, store }: { orgId: string; projectId: string; store: string }) {
  const { client } = useSession();
  const changes = useApiQuery(["agents", "datastore", "changes", orgId, projectId, store], () => wrap(() => client.datastore.changes(orgId, projectId, store, { limit: 20 })));
  const list: DatastoreChange[] = [...(changes.data?.changes ?? [])].reverse();
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div>
          <CardTitle>Recent changes</CardTitle>
          <CardDescription>The last 20 writes (kept 7 days), newest first. Values are not kept here.</CardDescription>
        </div>
        <Button size="sm" variant="ghost" onClick={changes.reload}>
          Refresh
        </Button>
      </CardHeader>
      <CardContent className="text-sm">
        {list.length ? (
          <ul className="space-y-1">
            {list.map((c) => (
              <li key={c.seq} className="flex justify-between gap-2">
                <span className="truncate font-mono text-xs">{changeLine(c)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{new Date(c.at).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">{changes.loading ? "Loading…" : "No changes yet."}</p>
        )}
      </CardContent>
    </Card>
  );
}
