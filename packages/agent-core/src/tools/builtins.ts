import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { untrusted } from "../prompt";

// The built-in tools, ported from sourceplane/ai-slackbot's run-agent.ts
// (getWeather, throwDice, searchWeb, the just-bash sandbox). In agentdesk
// they are the server named `builtin` in the grant model: a bot gets only
// the ones it is granted, and the OPA policy still applies upstream's safety
// rules to bash and the file tools.

export { BUILTIN_TOOL_NAMES, BUILTIN_TOOL_DESCRIPTIONS, type BuiltinToolName } from "../refs";

export type SearchWeb = (
  query: string,
  specificDomain: string | null,
) => Promise<{ title: string | null; url: string; snippet: string }[]>;

/** Exa web search, built only when the org stored an Exa key. */
export function exaSearch(apiKey: string | undefined | null): SearchWeb | undefined {
  if (!apiKey) return undefined;
  return async (query, specificDomain) => {
    const { default: Exa } = await import("exa-js");
    const exa = new Exa(apiKey);
    const { results } = await exa.searchAndContents(query, {
      livecrawl: "always",
      numResults: 3,
      ...(specificDomain ? { includeDomains: [specificDomain] } : {}),
    });
    return results.map((r: { title: string | null; url: string; text: string }) => ({
      title: r.title,
      url: r.url,
      snippet: r.text.slice(0, 1000),
    }));
  };
}

let bashToolsPromise: Promise<Record<string, unknown>> | undefined;

/** bash/readFile/writeFile over just-bash, built once per isolate. */
export function getBashTools(): Promise<Record<string, unknown>> {
  if (!bashToolsPromise) {
    bashToolsPromise = import("bash-tool")
      .then(({ createBashTool }) =>
        createBashTool({
          files: {
            "README.md": "# Sandbox\n\nAn in-memory workspace for this agent.\n",
            "notes.txt": "line one\nline two\nline three\n",
          },
        }),
      )
      .then((r: { tools: Record<string, unknown> }) => r.tools);
    bashToolsPromise.catch(() => {
      bashToolsPromise = undefined;
    });
  }
  return bashToolsPromise;
}

/** Input of askChoice, as the model gives it. */
export interface AskChoiceInput {
  question: string;
  options: { label: string; value?: string; style?: "primary" | "danger" }[];
  only?: string[];
  expiresInMinutes?: number;
}
/** Posts the question in the thread (Slack only); absent elsewhere (the playground). */
export type AskChoice = (input: AskChoiceInput) => Promise<{ promptId: string }>;

export async function builtinTools(opts: {
  granted: string[];
  askChoice?: AskChoice;
  searchWeb?: SearchWeb;
  fetchImpl?: typeof fetch;
  onStatus?: (status: string) => void;
}): Promise<ToolSet> {
  const want = new Set(opts.granted);
  const f = opts.fetchImpl ?? fetch;
  const tools: ToolSet = {};

  if (want.has("getWeather")) {
    tools.getWeather = tool({
      description: "Get the current weather for a city. Only requires the city name — coordinates are looked up server-side.",
      inputSchema: z.object({ city: z.string().describe("City name only, e.g. 'San Francisco'.") }),
      execute: async ({ city }) => {
        opts.onStatus?.(`is getting weather for ${city}...`);
        const geo = (await f(
          `https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city)}`,
        ).then((r) => r.json())) as { results?: { latitude: number; longitude: number }[] };
        const hit = geo?.results?.[0];
        if (!hit) return { error: `Could not geocode "${city}".`, city };
        const w = (await f(
          `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}&current=temperature_2m,weathercode,relativehumidity_2m&timezone=auto`,
        ).then((r) => r.json())) as { current: Record<string, number> };
        return {
          temperature: w.current.temperature_2m,
          weatherCode: w.current.weathercode,
          humidity: w.current.relativehumidity_2m,
          city,
        };
      },
    });
  }

  if (want.has("throwDice")) {
    tools.throwDice = tool({
      description: "Roll a six-sided die and return a number between 1 and 6",
      inputSchema: z.object({}),
      execute: async () => {
        opts.onStatus?.("is rolling a die...");
        return { roll: Math.floor(Math.random() * 6) + 1 };
      },
    });
  }

  if (want.has("searchWeb") && opts.searchWeb) {
    const search = opts.searchWeb;
    tools.searchWeb = tool({
      description: "Use this to search the web for information",
      inputSchema: z.object({
        query: z.string(),
        specificDomain: z
          .string()
          .nullable()
          .describe("a domain to search if the user specifies e.g. bbc.com. Only the domain name, without the protocol"),
      }),
      execute: async ({ query, specificDomain }) => {
        opts.onStatus?.(`is searching the web for ${query}...`);
        return untrusted({ results: await search(query, specificDomain) });
      },
    });
  }

  if (want.has("bash") || want.has("readFile") || want.has("writeFile")) {
    const bash = await getBashTools();
    for (const name of ["bash", "readFile", "writeFile"] as const) {
      if (want.has(name) && bash[name]) tools[name] = bash[name] as ToolSet[string];
    }
  }
  if (want.has("askChoice")) {
    tools.askChoice = tool({
      description:
        "Ask the people in this Slack thread a question with 2–5 buttons, when you need a decision or a choice before you go on. After calling it, stop: the click arrives as the next message, starting with [button], naming who chose what. Do not ask the same question twice.",
      inputSchema: z.object({
        question: z.string().min(1).max(2900).describe("The question, in Slack mrkdwn."),
        options: z
          .array(z.object({ label: z.string().min(1).max(75), value: z.string().max(100).optional(), style: z.enum(["primary", "danger"]).optional() }))
          .min(2)
          .max(5)
          .describe("2–5 buttons, in order."),
        only: z.array(z.string()).max(20).optional().describe("Slack user ids who may answer (e.g. U0123ABCD); default: anyone in the channel."),
        expiresInMinutes: z.number().int().min(1).max(10080).optional().describe("How long it stays open; default a day."),
      }),
      execute: async (input) => {
        if (!opts.askChoice) {
          // The playground and MCP have no Slack thread to post into.
          return { asked: false, note: "Not in Slack, so no buttons were posted. Ask the question in your reply instead, listing the options.", question: input.question, options: input.options.map((o) => o.label) };
        }
        try {
          const { promptId } = await opts.askChoice(input as AskChoiceInput);
          return { asked: true, promptId, note: "Posted with buttons. Stop here; the answer arrives as the next message." };
        } catch (e) {
          return { asked: false, error: (e as Error).message };
        }
      },
    });
  }

  return tools;
}
