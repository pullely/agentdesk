import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { DEFAULT_APP_CONFIG, resolveAppConfig, setAppConfig } from "@web-console-next/lib/app-config";
import { SessionProvider, useSession } from "@web-console-next/lib/session";

// Which API the console signs a visitor in to on each of Desky's domains, by
// what their browser remembers from earlier visits.

const env = { CONSOLE_CUSTOM_HOSTS: "app.desky.work=prod,stage.desky.work=stage" };
const unbuilt = { ...DEFAULT_APP_CONFIG, deployEnv: undefined };
const key = (name: string) => `${DEFAULT_APP_CONFIG.storagePrefix}.${name}`;

function visit(host: string, remembered: Record<string, string> = {}) {
  const store = new Map(Object.entries(remembered));
  const scope = globalThis as unknown as { window?: unknown };
  scope.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null } };
  try {
    setAppConfig(resolveAppConfig(env, unbuilt, host));
    let seen: { target: string; token: string | null; choices: number } | undefined;
    const Probe = () => {
      const s = useSession();
      seen = { target: s.target.name, token: s.token, choices: s.availableTargets.length };
      return null;
    };
    renderToString(createElement(SessionProvider, null, createElement(Probe)));
    return seen;
  } finally {
    delete scope.window;
    setAppConfig(DEFAULT_APP_CONFIG);
  }
}

describe("the API a visitor signs in to", () => {
  it("is prod on a first visit to app.desky.work, with nothing to choose", () => {
    expect(visit("app.desky.work")).toEqual({ target: "prod", token: null, choices: 1 });
  });

  it("is still prod, and still signed in, for someone who had picked prod", () => {
    const remembered = { [key("target")]: "prod", [key("token")]: "t" };
    expect(visit("app.desky.work", remembered)).toEqual({ target: "prod", token: "t", choices: 1 });
  });

  it("is prod for a browser that remembers stage from before", () => {
    expect(visit("app.desky.work", { [key("target")]: "stage" })).toEqual({ target: "prod", token: null, choices: 1 });
  });

  it("is stage on the team's test console", () => {
    expect(visit("stage.desky.work")).toEqual({ target: "stage", token: null, choices: 1 });
  });
});
