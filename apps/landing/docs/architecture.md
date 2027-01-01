# landing — architecture

A `cloudflare-workers-assets-turbo` component: plain HTML and CSS in
`apps/landing/public`, no framework, no JavaScript in the page, no
third-party fonts, scripts or trackers. The one `<script>` a page may hold is
its JSON-LD structured data (`type="application/ld+json"`), which browsers
never run, so the CSP stays as it is.

## What ships

| File | What |
|---|---|
| `public/index.html`, `public/styles.css` | The page: hero, features, how it works, connect over MCP, the CLI, footer. Light and dark follow `prefers-color-scheme`. |
| `public/cli/index.html` | The CLI guide at `/cli/`: install, sign in, commands, the relay wait, settings. |
| `public/use-cases/`, `public/guides/` | Use-case pages and guides (articles), each an `index.html` in its own directory, with an index page for each section. They share the home page's header and footer and the `.article` styles in `styles.css`, and each article carries the sign-up block (`.start`) under its introduction and before its sources; the build checks both. |
| `public/install.sh`, `public/install.ps1` | The desky CLI installers (`curl -fsSL https://desky.work/install.sh \| sh`, `irm https://desky.work/install.ps1 \| iex`). They download `desky-<target>` archives from the `pullely/agentdesk` GitHub releases that `.github/workflows/desky-cli.yml` publishes, and check them against `SHA256SUMS`. |
| `public/404.html` | Served for any path that matches no file (`not_found_handling: 404-page`). |
| `public/favicon.svg` | The Desky mark: a speech bubble standing on desk legs. |
| `public/favicon.ico`, `favicon-32.png`, `apple-touch-icon.png`, `icon-512.png`, `og-image.png` | Rasterised from the mark by `brand/render.sh` (headless Chrome + `sips`), committed. |
| `public/robots.txt`, `sitemap.xml`, `llms.txt`, `site.webmanifest` | Crawl and install metadata. The sitemap and `llms.txt` (a plain-text map of the site for language models) list every page. |
| `public/_headers` | Security headers (a CSP that allows only same-origin styles and images) and cache lifetimes for the stylesheet and images. |

## Bindings and wiring

- `ASSETS` — the static assets in `public/`.

No service bindings, no D1, no KV, so the Worker has a committed
`wrangler.jsonc` rather than a rendered `wrangler.template.jsonc`. The deploy
names it per environment (`--name agentdesk-landing-<env>`).

## The Worker script

Static assets answer before any script. `src/worker.js` sees only requests
that match no file, and passes them to `env.ASSETS.fetch`, which answers with
`404.html`. It exists because the composition deploys a Worker entrypoint.

## The build

`pnpm --filter @saas/landing build` runs `scripts/check.mjs`: required meta
tags, local links and anchors, alt text, no scripts or off-site assets, icon
sizes, and WCAG AA contrast for every colour pair in `styles.css`, light and
dark. For every page it finds under `public/` it also checks the canonical
URL and `og:url` against the page's path, that its JSON-LD parses and has the
types it should (the home page: Organization, WebSite, SoftwareApplication;
a guide: BlogPosting and BreadcrumbList; any other page: BreadcrumbList), and
that `sitemap.xml` and `llms.txt` list it. Off-site links are allowed only on
`<a>` and only to the sources the guides cite (`CITED_ORIGINS`). It also checks that the installers ship and still name the release
archives the CLI workflow publishes.
