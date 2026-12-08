// agentdesk-agent-jobs JB-2: the job template language (design §6). Logic-
// less: {{path}}, {{json path}}, {{#each path}}…{{/each}} (with {{this}} and
// {{this.x}}), {{#if path}}…{{/if}}. Nothing else: no helpers, no code.
//
// In "json" mode every insertion is escaped for where it lands: inside a
// string literal it becomes string content, outside one it becomes a whole
// JSON value. No inserted value can change the body's structure.

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export const TEMPLATE_MAX_BYTES = 16 * 1024;
export const RENDER_MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const MAX_ITEMS = 1000;

/** A value from outside agentdesk's control (an event body, a store value). */
export class Untrusted {
  constructor(readonly value: unknown) {}
}
export function untrusted(value: unknown): Untrusted {
  return value instanceof Untrusted ? value : new Untrusted(value);
}

type Node =
  | { t: "text"; s: string }
  | { t: "var"; path: string[]; json: boolean; raw: string }
  | { t: "each"; path: string[]; body: Node[] }
  | { t: "if"; path: string[]; body: Node[] };

const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;

function parsePath(raw: string, where: string): string[] {
  if (!PATH_RE.test(raw)) throw new TemplateError(`"${raw}" in ${where} is not a variable path.`);
  return raw.split(".");
}

const cache = new Map<string, Node[]>();

/** Parse a template; throws TemplateError naming the problem. */
export function parseTemplate(src: string): Node[] {
  if (typeof src !== "string") throw new TemplateError("A template is a string.");
  const hit = cache.get(src);
  if (hit) return hit;
  if (new TextEncoder().encode(src).length > TEMPLATE_MAX_BYTES) throw new TemplateError(`A template is at most ${TEMPLATE_MAX_BYTES} bytes.`);
  const root: Node[] = [];
  const stack: Array<{ kind: "each" | "if"; body: Node[] }> = [];
  const top = () => (stack.length ? stack[stack.length - 1]!.body : root);
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{{", i);
    if (open < 0) {
      top().push({ t: "text", s: src.slice(i) });
      break;
    }
    if (open > i) top().push({ t: "text", s: src.slice(i, open) });
    const close = src.indexOf("}}", open + 2);
    if (close < 0) throw new TemplateError(`A "{{" at character ${open} is never closed.`);
    const tag = src.slice(open + 2, close).trim();
    i = close + 2;
    if (tag.startsWith("#")) {
      const m = /^#(each|if)\s+(\S+)$/.exec(tag);
      if (!m) throw new TemplateError(`"{{${tag}}}" is not a block; use {{#each path}} or {{#if path}}.`);
      if (stack.length >= MAX_DEPTH) throw new TemplateError(`Blocks nest at most ${MAX_DEPTH} deep.`);
      const kind = m[1] as "each" | "if";
      const node: { t: "each" | "if"; path: string[]; body: Node[] } = { t: kind, path: parsePath(m[2]!, `{{#${kind}}}`), body: [] };
      top().push(node);
      stack.push({ kind, body: node.body });
    } else if (tag.startsWith("/")) {
      const kind = tag.slice(1).trim();
      const cur = stack.pop();
      if (!cur) throw new TemplateError(`"{{/${kind}}}" has no matching block.`);
      if (cur.kind !== kind) throw new TemplateError(`"{{/${kind}}}" closes a {{#${cur.kind}}} block.`);
    } else if (tag.startsWith("json ")) {
      const raw = tag.slice(5).trim();
      top().push({ t: "var", path: parsePath(raw, "{{json}}"), json: true, raw });
    } else {
      top().push({ t: "var", path: parsePath(tag, "{{…}}"), json: false, raw: tag });
    }
  }
  if (stack.length) throw new TemplateError(`A {{#${stack[stack.length - 1]!.kind}}} block is never closed.`);
  if (cache.size > 500) cache.clear();
  cache.set(src, root);
  return root;
}

/** Every variable path a template reads, as dotted strings. */
export function templateRefs(src: string): string[] {
  const out = new Set<string>();
  const walk = (nodes: Node[]) => {
    for (const n of nodes) {
      if (n.t === "text") continue;
      out.add(n.path.join("."));
      if (n.t === "each" || n.t === "if") walk(n.body);
    }
  };
  walk(parseTemplate(src));
  return [...out];
}

/** The secret names a template reads ({{secret.NAME}}). */
export function secretRefs(src: string): string[] {
  return templateRefs(src)
    .filter((p) => p.startsWith("secret."))
    .map((p) => p.slice(7));
}

/**
 * Parse and check a template for a place in a request. Secrets are allowed
 * in headers only (design §6).
 */
export function checkTemplate(src: string, place: "header" | "body" | "url" | "text"): void {
  const refs = templateRefs(src);
  if (place !== "header" && refs.some((r) => r === "secret" || r.startsWith("secret."))) {
    throw new TemplateError("{{secret.NAME}} may be used in headers only.");
  }
  for (const r of refs) {
    if (r === "secret") throw new TemplateError("Name the secret: {{secret.NAME}}.");
  }
}

export type RenderMode = "json" | "text" | "header" | "url";

export interface RenderOptions {
  /** Text mode only: how an untrusted value is presented (e.g. to a model). */
  wrapUntrusted?: (text: string) => string;
}

interface Resolved {
  value: unknown;
  untrusted: boolean;
}

function resolve(path: string[], root: unknown, scope: Resolved[]): Resolved {
  let cur: Resolved;
  let rest: string[];
  if (path[0] === "this") {
    cur = scope.length ? scope[scope.length - 1]! : { value: undefined, untrusted: false };
    rest = path.slice(1);
  } else {
    cur = { value: root, untrusted: false };
    rest = path;
  }
  if (cur.value instanceof Untrusted) cur = { value: cur.value.value, untrusted: true };
  for (const seg of rest) {
    const v = cur.value;
    let next: unknown;
    if (Array.isArray(v) && /^\d+$/.test(seg)) next = v[Number(seg)];
    else if (v !== null && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, seg)) {
      next = (v as Record<string, unknown>)[seg];
    } else next = undefined;
    cur = next instanceof Untrusted ? { value: next.value, untrusted: true } : { value: next, untrusted: cur.untrusted };
  }
  return cur;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return v !== undefined && v !== null && v !== false && v !== "" && v !== 0;
}

/** Plain JSON: Untrusted marks removed. */
function plain(v: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (v instanceof Untrusted) return plain(v.value, depth + 1);
  if (Array.isArray(v)) return v.map((x) => plain(x, depth + 1));
  if (v !== null && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = plain(x, depth + 1);
    return o;
  }
  return v;
}

function asText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(plain(v));
}

function asJson(v: unknown): string {
  const s = JSON.stringify(plain(v));
  return s === undefined ? "null" : s;
}

/** Render a template against `vars`. Throws TemplateError. */
export function renderTemplate(src: string, vars: unknown, mode: RenderMode = "text", opts: RenderOptions = {}): string {
  const nodes = parseTemplate(src);
  let out = "";
  // JSON lexer state over the template's own text (insertions never change it).
  let inString = false;
  let escaped = false;
  const lex = (s: string) => {
    for (const ch of s) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
    }
  };
  const emit = (s: string) => {
    out += s;
    if (out.length > RENDER_MAX_BYTES) throw new TemplateError(`A rendered template is at most ${RENDER_MAX_BYTES} bytes.`);
  };
  const insert = (r: Resolved, json: boolean) => {
    switch (mode) {
      case "json": {
        if (inString) {
          const text = json ? asJson(r.value) : asText(r.value);
          emit(JSON.stringify(text).slice(1, -1));
        } else {
          emit(asJson(r.value === undefined ? null : r.value));
        }
        return;
      }
      case "header": {
        const text = json ? asJson(r.value) : asText(r.value);
        emit(text.replace(/[\u0000-\u001f\u007f]+/g, " "));
        return;
      }
      case "url":
        emit(encodeURIComponent(json ? asJson(r.value) : asText(r.value)));
        return;
      default: {
        const text = json ? asJson(r.value) : asText(r.value);
        emit(r.untrusted && opts.wrapUntrusted ? opts.wrapUntrusted(text) : text);
      }
    }
  };
  const walk = (list: Node[], scope: Resolved[]) => {
    for (const n of list) {
      if (n.t === "text") {
        emit(n.s);
        if (mode === "json") lex(n.s);
      } else if (n.t === "var") {
        insert(resolve(n.path, vars, scope), n.json);
      } else if (n.t === "if") {
        if (truthy(resolve(n.path, vars, scope).value)) walk(n.body, scope);
      } else {
        const r = resolve(n.path, vars, scope);
        if (!Array.isArray(r.value)) continue;
        if (r.value.length > MAX_ITEMS) throw new TemplateError(`{{#each}} repeats at most ${MAX_ITEMS} items.`);
        for (const item of r.value) {
          const el: Resolved = item instanceof Untrusted ? { value: item.value, untrusted: true } : { value: item, untrusted: r.untrusted };
          walk(n.body, [...scope, el]);
        }
      }
    }
  };
  walk(nodes, []);
  if (mode === "json") {
    try {
      JSON.parse(out);
    } catch {
      throw new TemplateError("The rendered body is not valid JSON; check the template's commas and quotes.");
    }
  }
  return out;
}

/**
 * Check that a URL template cannot choose the host: the text before the first
 * insertion must already hold "https://host/" (or "?" / "#" after the host).
 */
export function checkUrlTemplate(src: string): void {
  parseTemplate(src);
  const idx = src.indexOf("{{");
  const fixed = idx < 0 ? src : src.slice(0, idx);
  if (idx < 0) {
    if (!/^https:\/\/[^/?#\s{}@]+([/?#]|$)/i.test(fixed)) throw new TemplateError("The URL must start with https:// and a host.");
    return;
  }
  if (!/^https:\/\/[^/?#\s{}@]+[/?#]/i.test(fixed)) {
    throw new TemplateError("A URL template may fill the path and query only: write https://host/ before any {{…}}.");
  }
}
