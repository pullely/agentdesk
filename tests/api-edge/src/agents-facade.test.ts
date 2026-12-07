import { agentsTarget, handleConnectorsCallback, handlePublicAvatar, isConnectorsCallback, isPublicAvatar } from "@api-edge/agents-facade";

// agentdesk: the agents route table, and the one public route (AD-9) — the
// MCP connector OAuth callback, forwarded with its query and nothing else.

describe("agents routes", () => {
  it("sends a connector's sync and authorize to connectors-worker", () => {
    expect(agentsTarget("/v1/organizations/org_x/connectors")).toBe("CONNECTORS_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/connectors/mcs_1/sync")).toBe("CONNECTORS_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/connectors/mcs_1/authorize")).toBe("CONNECTORS_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/connectors/mcs_1/other")).toBeNull();
    expect(agentsTarget("/v1/organizations/org_x/agents/prj_1/mcp")).toBe("AGENT_MCP_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/agents/prj_1/mcp/keys")).toBe("AGENT_MCP_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/agents/prj_1/mcp/approvals/mca_1")).toBe("AGENT_MCP_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/mcp/clients/mcc_1")).toBe("AGENT_MCP_WORKER");
    expect(agentsTarget("/v1/organizations/org_x/mcp/authorize/AbC_12-x")).toBe("AGENT_MCP_WORKER");
  });

  it("sends an agent's datastore to bots-worker (DS-3)", () => {
    const p = "/v1/organizations/org_x/projects/prj_1/datastore";
    expect(agentsTarget(p)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/items`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/items/draft%3Aint-229%3Aack-1`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/export`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/other`)).toBeNull();
    expect(agentsTarget(`${p}/drafts/items/a/b`)).toBeNull();
    // DS-7: the change log and shares.
    expect(agentsTarget(`${p}/drafts/changes`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/shares`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/shares/prj_2`)).toBe("BOTS_WORKER");
    expect(agentsTarget(`${p}/drafts/shares/prj_2/x`)).toBeNull();
    expect(agentsTarget(`${p}/drafts/changes/1`)).toBeNull();
  });
});

describe("connector OAuth callback", () => {
  it("matches only the callback path, which needs no session", () => {
    expect(isConnectorsCallback("/v1/connectors/oauth/callback")).toBe(true);
    expect(isConnectorsCallback("/v1/connectors/oauth/callback/x")).toBe(false);
    expect(agentsTarget("/v1/connectors/oauth/callback")).toBeNull();
  });

  it("forwards GET with the query string and no credentials; refuses other methods", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const env = {
      CONNECTORS_WORKER: {
        fetch: async (url: string, init: RequestInit) => {
          calls.push({ url, init });
          return new Response("<html>ok</html>", { headers: { "content-type": "text/html" } });
        },
      },
    } as never;
    const req = new Request("https://api.example/v1/connectors/oauth/callback?code=c1&state=s1", { headers: { cookie: "session=secret", authorization: "Bearer x" } });
    const res = await handleConnectorsCallback(req, env, "req_1");
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe("https://agents.internal/v1/connectors/oauth/callback?code=c1&state=s1");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
    expect((await handleConnectorsCallback(new Request("https://api.example/v1/connectors/oauth/callback", { method: "POST" }), env, "req_2")).status).toBe(405);
  });

  it("hands the worker's redirect back to the console to the browser, unfollowed", async () => {
    // A service binding sends every request to the bound worker, whatever its
    // URL: a followed redirect to the console would reach connectors-worker
    // without a session and come back as 401 (found on stage with BrokeCRM).
    const seen: RequestInit[] = [];
    const env = {
      CONNECTORS_WORKER: {
        fetch: async (_url: string, init: RequestInit) => {
          seen.push(init);
          return new Response(null, { status: 302, headers: { location: "https://console.example/orgs/acme/connections" } });
        },
      },
    } as never;
    const res = await handleConnectorsCallback(new Request("https://api.example/v1/connectors/oauth/callback?code=c&state=s"), env, "req_3");
    expect(seen[0]!.redirect).toBe("manual");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://console.example/orgs/acme/connections");
  });
});

describe("public agent avatar (AD-48)", () => {
  const PRJ = `prj_${"a1".repeat(16)}`;
  it("matches only an agent's avatar path; the upload route needs a session", () => {
    expect(isPublicAvatar(`/v1/avatars/${PRJ}.png`)).toBe(true);
    expect(isPublicAvatar(`/v1/avatars/${PRJ}.svg`)).toBe(false);
    expect(isPublicAvatar("/v1/avatars/org_1.png")).toBe(false);
    expect(isPublicAvatar(`/v1/avatars/${PRJ}.png/x`)).toBe(false);
    expect(agentsTarget(`/v1/avatars/${PRJ}.png`)).toBeNull();
    expect(agentsTarget(`/v1/organizations/org_x/projects/${PRJ}/bot/avatar`)).toBe("BOTS_WORKER");
  });

  it("forwards GET and HEAD to bots-worker with no credentials, the image as is; refuses writes", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const env = {
      BOTS_WORKER: {
        fetch: async (url: string, init: RequestInit) => {
          calls.push({ url, init });
          return new Response(init.method === "HEAD" ? null : new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png", "cache-control": "public, max-age=300" } });
        },
      },
    } as never;
    const res = await handlePublicAvatar(new Request(`https://api.example/v1/avatars/${PRJ}.png?v=g1`, { headers: { authorization: "Bearer x", cookie: "s=1" } }), env, "req_a");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([137, 80, 78, 71]);
    expect(calls[0]!.url).toBe(`https://agents.internal/v1/avatars/${PRJ}.png?v=g1`);
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-actor-subject-id")).toBeNull();
    expect((await handlePublicAvatar(new Request(`https://api.example/v1/avatars/${PRJ}.png`, { method: "HEAD" }), env, "req_b")).status).toBe(200);
    expect(calls[1]!.init.method).toBe("HEAD");
    expect((await handlePublicAvatar(new Request(`https://api.example/v1/avatars/${PRJ}.png`, { method: "PUT", body: "x" }), env, "req_c")).status).toBe(405);
  });
});
