#!/usr/bin/env node
// The landing page's build step: there is nothing to compile, so the build
// checks what ships instead (zero dependencies). It fails on a missing meta
// tag, a broken local link or anchor, an image without alt text, a script or
// a third-party asset, an icon of the wrong size, or a colour pair in
// styles.css under WCAG AA contrast (4.5:1), in light and in dark. It also
// checks the search metadata: each page's canonical URL, its structured data
// (JSON-LD, the one <script> a page may hold: data, never run), and that the
// sitemap and llms.txt list every page.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const read = (f) => readFileSync(join(root, f), "utf8");
const errors = [];
const fail = (msg) => errors.push(msg);

// ---- files that must ship
for (const f of [
  "index.html", "404.html", "styles.css", "robots.txt", "sitemap.xml", "_headers",
  "site.webmanifest", "favicon.svg", "favicon.ico", "favicon-32.png",
  "apple-touch-icon.png", "icon-512.png", "og-image.png",
  "install.sh", "install.ps1", "cli/index.html", "llms.txt",
]) {
  if (!existsSync(join(root, f))) fail(`missing public/${f}`);
}

// ---- PNG sizes (IHDR width/height at bytes 16..24)
const pngSize = (f) => {
  const b = readFileSync(join(root, f));
  if (b.toString("latin1", 1, 4) !== "PNG") return null;
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};
for (const [f, w, h] of [
  ["favicon-32.png", 32, 32], ["apple-touch-icon.png", 180, 180],
  ["icon-512.png", 512, 512], ["og-image.png", 1200, 630],
]) {
  if (!existsSync(join(root, f))) continue;
  const s = pngSize(f);
  if (!s || s[0] !== w || s[1] !== h) fail(`${f} is ${s ? s.join("x") : "not a PNG"}, want ${w}x${h}`);
}

// ---- HTML pages
const ALLOWED_ORIGINS = ["https://desky.work", "https://app.desky.work", "https://mcp.desky.work", "https://github.com/pullely/agentdesk"];
// The guides cite their sources. A plain <a> link (never an asset) may go to
// these sites, the primary sources the guides quote.
const CITED_ORIGINS = [
  "https://modelcontextprotocol.io", "https://www.anthropic.com", "https://docs.slack.dev", "https://slack.com",
  "https://code.claude.com", "https://linear.app", "https://github.com/github/github-mcp-server",
  "https://viktor.com", "https://github.com/slackapi", "https://claude.com", "https://support.claude.com",
  "https://help.openai.com", "https://openai.com", "https://chatgpt.com",
];
// Every HTML page in public/, as a path (cli/index.html).
const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
  const rel = dir ? `${dir}/${e.name}` : e.name;
  return e.isDirectory() ? walk(rel) : e.name.endsWith(".html") ? [rel] : [];
});
const PAGES = walk("").sort();
// The URL a page answers on: cli/index.html -> https://desky.work/cli/
const urlOf = (file) => `https://desky.work/${file.replace(/(^|\/)index\.html$/, "$1")}`;
// Pages that search engines index (404.html is marked noindex).
const INDEXED = PAGES.filter((f) => f !== "404.html");

function checkJsonLd(file, html) {
  const blocks = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  if ((html.match(/<script/gi) || []).length !== blocks.length) fail(`${file}: unclosed <script>`);
  const types = [];
  for (const [, attrs, body] of blocks) {
    if (attrs.trim() !== 'type="application/ld+json"') { fail(`${file}: has a <script> that is not JSON-LD`); continue; }
    let data;
    try { data = JSON.parse(body); } catch (e) { fail(`${file}: JSON-LD does not parse: ${e.message}`); continue; }
    if (data["@context"] !== "https://schema.org") fail(`${file}: JSON-LD @context is not https://schema.org`);
    for (const node of data["@graph"] ?? [data]) types.push(node["@type"]);
    for (const m of body.matchAll(/"(https:\/\/desky\.work\/[^"#]*)/g)) {
      const path = new URL(m[1]).pathname;
      const f = path === "/" ? "index.html" : path.endsWith("/") ? `${path.slice(1)}index.html` : path.slice(1);
      if (!existsSync(join(root, f))) fail(`${file}: JSON-LD names ${m[1]}, which is not in public/`);
    }
  }
  return types;
}

function checkPage(file, { full, wantTypes = [] }) {
  const html = read(file);
  const has = (re, what) => { if (!re.test(html)) fail(`${file}: missing ${what}`); };
  has(/<html lang="en">/, "<html lang>");
  has(/<meta charset="utf-8">/, "charset");
  has(/<meta name="viewport"/, "viewport");
  has(/<title>[^<]+<\/title>/, "title");
  has(/<main id="main"/, "<main id=main>");
  if ((html.match(/<h1[\s>]/g) || []).length !== 1) fail(`${file}: want exactly one <h1>`);
  const types = checkJsonLd(file, html);
  for (const t of wantTypes) if (!types.includes(t)) fail(`${file}: JSON-LD has no ${t}`);
  if (full) {
    const canonical = urlOf(file);
    has(/<meta name="description" content="[^"]{50,160}">/, "description (50-160 chars)");
    has(new RegExp(`<link rel="canonical" href="${canonical}">`), `canonical ${canonical}`);
    has(new RegExp(`<meta property="og:url" content="${canonical}">`), `og:url ${canonical}`);
    for (const p of ["og:type", "og:url", "og:title", "og:description", "og:image", "og:image:alt"]) {
      has(new RegExp(`<meta property="${p}" content="[^"]+">`), p);
    }
    for (const n of ["twitter:card", "twitter:title", "twitter:description", "twitter:image"]) {
      has(new RegExp(`<meta name="${n}" content="[^"]+">`), n);
    }
    has(/<header[\s>]/, "<header>");
    has(/<nav aria-label=/, "labelled <nav>");
    has(/<footer[\s>]/, "<footer>");
    has(/href="https:\/\/app\.desky\.work"/, "console link");
    has(/href="mailto:hello@desky\.work"/, "contact link");
  }
  for (const m of html.matchAll(/<img\b[^>]*>/g)) {
    if (!/\balt="/.test(m[0])) fail(`${file}: <img> without alt: ${m[0]}`);
  }
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of html.matchAll(/<(\w+)\b[^>]*?\b(?:href|src)="([^"]+)"/g)) {
    const [, tag, url] = m;
    if (url.startsWith("#")) {
      if (!ids.has(url.slice(1))) fail(`${file}: anchor ${url} has no target`);
    } else if (url.startsWith("/")) {
      const [bare, frag] = url.split("#");
      const path = bare === "/" ? "index.html" : bare.endsWith("/") ? `${bare.slice(1)}index.html` : bare.slice(1);
      if (!existsSync(join(root, path))) fail(`${file}: ${url} does not exist in public/`);
      else if (frag && path.endsWith(".html") && !new RegExp(`\\bid="${frag}"`).test(read(path))) fail(`${file}: ${url}: no id="${frag}" in ${path}`);
    } else if (url.startsWith("mailto:")) {
      // fine
    } else if (ALLOWED_ORIGINS.some((o) => url === o || url.startsWith(`${o}/`))) {
      // fine
    } else if (tag === "a" && CITED_ORIGINS.some((o) => url === o || url.startsWith(`${o}/`))) {
      // a cited source, linked, never loaded
    } else {
      fail(`${file}: link or asset outside desky.work: ${url}`);
    }
  }
  // og/twitter images must be absolute and on desky.work
  for (const m of html.matchAll(/content="(https:\/\/[^"]+\.(?:png|svg))"/g)) {
    const path = new URL(m[1]).pathname.slice(1);
    if (!existsSync(join(root, path))) fail(`${file}: ${m[1]} does not exist in public/`);
  }
}
// The home page names the product; every guide is an article; every other
// indexed page has a breadcrumb trail back to the home page.
for (const file of PAGES) {
  if (file === "404.html") { checkPage(file, { full: false }); continue; }
  const wantTypes = file === "index.html" ? ["Organization", "WebSite", "SoftwareApplication"]
    : /^guides\/.+\/index\.html$/.test(file) ? ["BlogPosting", "BreadcrumbList"]
    : ["BreadcrumbList"];
  checkPage(file, { full: true, wantTypes });
}
// Every guide and use case offers the sign-up twice: under its introduction and before its sources.
for (const file of PAGES.filter((f) => /^(guides|use-cases)\/.+\/index\.html$/.test(f))) {
  const html = read(file);
  const at = [...html.matchAll(/<a class="button primary" href="https:\/\/app\.desky\.work">/g)].map((m) => m.index);
  const firstH2 = html.indexOf("<h2"), sources = html.indexOf('<h2 id="sources">');
  if (at.length !== 2 || at[0] > firstH2 || at[1] < firstH2 || at[1] > sources) fail(`${file}: want one sign-up button before the first <h2> and one before Sources`);
}
if (!read("index.html").includes("https://mcp.desky.work/mcp")) fail("index.html: missing the MCP endpoint");

// ---- the CLI installers (CLI-1): they fetch release assets by these names
const installSh = read("install.sh");
const installPs1 = read("install.ps1");
if (!/^#!\/bin\/sh/.test(installSh)) fail("install.sh: must start with #!/bin/sh");
// macOS runs `sh` as bash 3.2, which reads a non-ASCII byte right after a
// variable as part of its name (`$target…` → "unbound variable" under set -u).
for (const [f, text] of [["install.sh", installSh], ["install.ps1", installPs1]]) {
  const bad = [...text].findIndex((c) => c.charCodeAt(0) > 127);
  if (bad >= 0) fail(`${f}: has a non-ASCII character at offset ${bad}; keep the installers plain ASCII`);
}
for (const [f, text] of [["install.sh", installSh], ["install.ps1", installPs1]]) {
  if (!text.includes("pullely/agentdesk")) fail(`${f}: does not download from pullely/agentdesk releases`);
  if (!text.includes("desky-cli-v")) fail(`${f}: does not know the desky-cli-v<version> tags`);
}
if (!/desky-\$\{target\}\.tar\.gz/.test(installSh)) fail("install.sh: archive name changed (desky-<target>.tar.gz)");
if (!/desky-\$target\.zip/.test(installPs1)) fail("install.ps1: archive name changed (desky-<target>.zip)");
const home = read("index.html");
if (!home.includes("curl -fsSL https://desky.work/install.sh | sh")) fail("index.html: missing the install command");

// ---- robots, sitemap and llms.txt: every indexed page, nothing else
if (!/Sitemap: https:\/\/desky\.work\/sitemap\.xml/.test(read("robots.txt"))) fail("robots.txt: no Sitemap line");
const sitemap = read("sitemap.xml");
const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (/<lastmod>(?!\d{4}-\d{2}-\d{2}<)/.test(sitemap)) fail("sitemap.xml: a <lastmod> that is not YYYY-MM-DD");
for (const f of INDEXED) if (!locs.includes(urlOf(f))) fail(`sitemap.xml: no ${urlOf(f)}`);
for (const loc of locs) if (!INDEXED.some((f) => urlOf(f) === loc)) fail(`sitemap.xml: ${loc} is not a page in public/`);
const llms = read("llms.txt");
if (!/^# Desky\n/.test(llms)) fail("llms.txt: must start with '# Desky'");
for (const f of INDEXED) if (!llms.includes(`(${urlOf(f)})`)) fail(`llms.txt: no link to ${urlOf(f)}`);
JSON.parse(read("site.webmanifest"));

// ---- contrast of the colour pairs styles.css uses, light and dark
const css = read("styles.css");
const block = (re) => Object.fromEntries([...(css.match(re)?.[1] ?? "").matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
const light = block(/:root\s*{([^}]*)}/);
const dark = { ...light, ...block(/prefers-color-scheme:\s*dark\)\s*{\s*:root\s*{([^}]*)}/) };
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const PAIRS = [
  ["text", "bg"], ["text", "bg-alt"], ["text", "surface"], ["text", "code-bg"],
  ["muted", "bg"], ["muted", "bg-alt"], ["muted", "surface"],
  ["accent", "bg"], ["accent", "surface"], ["accent-hover", "bg"],
  ["on-accent", "accent"], ["on-accent", "accent-hover"],
];
for (const [scheme, vars] of [["light", light], ["dark", dark]]) {
  for (const [fg, bg] of PAIRS) {
    if (!vars[fg] || !vars[bg]) { fail(`styles.css (${scheme}): --${fg} or --${bg} not set`); continue; }
    const r = ratio(vars[fg], vars[bg]);
    if (r < 4.5) fail(`styles.css (${scheme}): --${fg} on --${bg} is ${r.toFixed(2)}:1, under 4.5:1`);
  }
}

if (errors.length) {
  console.error(`landing check failed:\n  - ${errors.join("\n  - ")}`);
  process.exit(1);
}
console.log("landing check passed: pages, links, meta, icons and contrast");
