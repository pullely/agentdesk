"use client";

import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { wrap } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useApiQuery } from "@/lib/query";

// CLI-1 — `desky login` in a terminal opens this page with its code. The
// person checks the code matches the terminal and approves; the CLI then gets
// a session of its own. A code typed here is only looked up, never approved,
// until the person presses Approve.

const CODE_RE = /^[A-Za-z]{4}-?[A-Za-z]{4}$/;

function formatCode(raw: string): string {
  const c = raw.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 8);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export default function CliSignInPage() {
  const params = useSearchParams();
  const router = useRouter();
  const code = formatCode(params?.get("code") ?? "");
  const { client } = useSession();
  const [typed, setTyped] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<"approved" | "denied" | null>(null);

  const valid = CODE_RE.test(code);
  const req = useApiQuery(["cli-device", code], () => wrap(() => client.auth.getCliDeviceRequest(code)), { enabled: valid && !done });

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    const r = await wrap(() => client.auth.decideCliDeviceRequest(code, approve));
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setDone(approve ? "approved" : "denied");
  };

  if (done) {
    return (
      <div className="mx-auto w-full max-w-md space-y-4 p-4">
        <Card>
          <CardHeader>
            <CardTitle>{done === "approved" ? "The desky CLI is signed in" : "Sign-in denied"}</CardTitle>
            <CardDescription>
              {done === "approved"
                ? "Go back to your terminal. You can close this tab."
                : "The CLI was not signed in. If you did not run desky login, nothing else is needed."}
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  if (!valid) {
    return (
      <div className="mx-auto w-full max-w-md space-y-4 p-4">
        <Card>
          <CardHeader>
            <CardTitle>Sign in to the desky CLI</CardTitle>
            <CardDescription>Enter the code that <code>desky login</code> shows in your terminal.</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                router.replace(`/cli?code=${encodeURIComponent(formatCode(typed))}`);
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="cli-code">Code</Label>
                <Input
                  id="cli-code"
                  autoComplete="off"
                  placeholder="ABCD-EFGH"
                  value={typed}
                  onChange={(e) => setTyped(formatCode(e.target.value))}
                />
              </div>
              <Button type="submit" disabled={!CODE_RE.test(typed)}>Continue</Button>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  const data = req.data?.request;
  return (
    <div className="mx-auto w-full max-w-md space-y-4 p-4">
      <Card>
        <CardHeader>
          <CardTitle>Sign in to the desky CLI?</CardTitle>
          <CardDescription>
            Approve only if you ran <code>desky login</code> yourself and your terminal shows this code. The CLI can then do
            anything you can do in Desky, until you sign it out.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <p className="rounded-md border p-3 text-center font-mono text-2xl tracking-widest">{code}</p>
          {req.error ? <p className="text-destructive">{req.error.message}</p> : null}
          {data ? (
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Computer</dt>
              <dd>{data.clientHost ?? "Not reported"}</dd>
              <dt className="text-muted-foreground">Client</dt>
              <dd>{data.clientName ?? "desky CLI"}</dd>
              <dt className="text-muted-foreground">Expires</dt>
              <dd>{new Date(data.expiresAt).toLocaleTimeString()}</dd>
            </dl>
          ) : req.loading ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : null}
          {error ? <p className="text-destructive">{error}</p> : null}
          <div className="flex gap-2">
            <Button onClick={() => decide(true)} disabled={busy || !data}>{busy ? "Signing in…" : "Approve"}</Button>
            <Button variant="ghost" onClick={() => decide(false)} disabled={busy || !data}>Deny</Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
