import { buildBreadcrumbs } from "@web-console-next/components/shell/breadcrumbs";

const org = { orgSlug: "acme", orgName: "Acme Inc" };

describe("buildBreadcrumbs", () => {
  it("starts with the org name linking to its Projects home", () => {
    const crumbs = buildBreadcrumbs({ ...org, pathname: "/orgs/acme/usage" });
    expect(crumbs[0]).toEqual({ label: "Acme Inc", href: "/orgs/acme/projects" });
  });

  it("renders the org page itself as a single unlinked crumb", () => {
    expect(buildBreadcrumbs({ ...org, pathname: "/orgs/acme" })).toEqual([{ label: "Acme Inc" }]);
  });

  it("labels known segments and leaves the last crumb unlinked", () => {
    const crumbs = buildBreadcrumbs({ ...org, pathname: "/orgs/acme/settings/members" });
    expect(crumbs).toEqual([
      { label: "Acme Inc", href: "/orgs/acme/projects" },
      { label: "Settings", href: "/orgs/acme/settings" },
      { label: "Members" },
    ]);
  });

  it("links a project crumb onward to its environments list", () => {
    const crumbs = buildBreadcrumbs({
      ...org,
      pathname: "/orgs/acme/projects/demo-app/environments",
    });
    expect(crumbs).toEqual([
      { label: "Acme Inc", href: "/orgs/acme/projects" },
      { label: "Projects", href: "/orgs/acme/projects" },
      { label: "demo-app", href: "/orgs/acme/projects/demo-app/environments" },
      { label: "Environments" },
    ]);
  });

  it("renders environment detail with the env slug as the current page", () => {
    const crumbs = buildBreadcrumbs({
      ...org,
      pathname: "/orgs/acme/projects/demo-app/environments/prod",
    });
    expect(crumbs[crumbs.length - 1]).toEqual({ label: "prod" });
  });

  it("renders nested billing pages with every ancestor linked", () => {
    const crumbs = buildBreadcrumbs({
      ...org,
      pathname: "/orgs/acme/settings/billing/change-plan",
    });
    expect(crumbs).toEqual([
      { label: "Acme Inc", href: "/orgs/acme/projects" },
      { label: "Settings", href: "/orgs/acme/settings" },
      { label: "Billing & plan", href: "/orgs/acme/settings/billing" },
      { label: "Change plan" },
    ]);
  });

  it("leaves an unknown dynamic segment unlinked when not last", () => {
    const crumbs = buildBreadcrumbs({
      ...org,
      pathname: "/orgs/acme/settings/webhooks/ep_123",
    });
    expect(crumbs).toEqual([
      { label: "Acme Inc", href: "/orgs/acme/projects" },
      { label: "Settings", href: "/orgs/acme/settings" },
      { label: "Webhooks", href: "/orgs/acme/settings/webhooks" },
      { label: "ep_123" },
    ]);
  });

  it("falls back to an unlinked org crumb on a foreign pathname", () => {
    expect(buildBreadcrumbs({ ...org, pathname: "/account" })).toEqual([{ label: "Acme Inc" }]);
    expect(buildBreadcrumbs({ ...org, pathname: null })).toEqual([{ label: "Acme Inc" }]);
  });
});

describe("buildBreadcrumbs (Solo)", () => {
  it("roots the org crumb at the Account surface, not the suppressed projects page", () => {
    const crumbs = buildBreadcrumbs({ orgSlug: "acme", orgName: "Acme Inc", pathname: "/orgs/acme/settings", soloMode: true });
    expect(crumbs[0]).toEqual({ label: "Acme Inc", href: "/orgs/acme/settings" });
  });
});

describe("buildBreadcrumbs (CR-3 agent pages)", () => {
  it("labels the Agents area and the new-agent page", () => {
    const trail = buildBreadcrumbs({ orgSlug: "acme", orgName: "Acme", pathname: "/orgs/acme/agents/new", soloMode: false });
    expect(trail.map((c) => c.label)).toEqual(["Acme", "Agents", "New agent"]);
    expect(trail[1]?.href).toBe("/orgs/acme/agents");
  });

  it("labels Runs and Connections", () => {
    expect(buildBreadcrumbs({ orgSlug: "acme", orgName: "Acme", pathname: "/orgs/acme/runs", soloMode: false }).at(-1)?.label).toBe("Runs");
    expect(buildBreadcrumbs({ orgSlug: "acme", orgName: "Acme", pathname: "/orgs/acme/connections", soloMode: false }).at(-1)?.label).toBe("Connections");
  });
});

describe("buildBreadcrumbs — names (CR-5)", () => {
  it("names a dynamic segment when the page knows its name", () => {
    const crumbs = buildBreadcrumbs({ orgSlug: "acme", orgName: "Acme", pathname: "/orgs/acme/agents/p_1", soloMode: false, names: { p_1: "On-call copilot" } });
    expect(crumbs.map((c) => c.label)).toEqual(["Acme", "Agents", "On-call copilot"]);
  });
});
