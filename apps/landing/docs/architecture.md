# landing — architecture

A `cloudflare-workers-assets-turbo` component: plain HTML and CSS in
`apps/landing/public`, no framework, no JavaScript in the page, no
third-party fonts, scripts or trackers.

## What ships

| File | What |
|---|---|
| `public/index.html`, `public/styles.css` | The page: hero, features, how it works, connect over MCP, footer. Light and dark follow `prefers-color-scheme`. |
| `public/404.html` | Served for any path that matches no file (`not_found_handling: 404-page`). |
| `public/favicon.svg` | The Desky mark: a speech bubble standing on desk legs. |
| `public/favicon.ico`, `favicon-32.png`, `apple-touch-icon.png`, `icon-512.png`, `og-image.png` | Rasterised from the mark by `brand/render.sh` (headless Chrome + `sips`), committed. |
| `public/robots.txt`, `sitemap.xml`, `site.webmanifest` | Crawl and install metadata; canonical URL `https://desky.work/`. |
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
dark.
