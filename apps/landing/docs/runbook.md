# landing — runbook

## How it deploys

Merges to `main` that touch `apps/landing` converge automatically: CI plans
changed components (`orun plan --changed`) and runs this component's lane,
`stage` then `prod`. Stage answers on
`https://agentdesk-landing-stage.openproduct.workers.dev`, prod on
`https://agentdesk-landing-prod.openproduct.workers.dev` and, once the custom
domain is attached, `https://desky.work`.

## Changing the page

Edit `public/index.html` or `public/styles.css`, then run
`pnpm --filter @saas/landing build` (the checks) and look at it with
`pnpm --filter @saas/landing dev`. After changing the mark
(`public/favicon.svg`), run `apps/landing/brand/render.sh` on a Mac with
Google Chrome to regenerate the PNGs and `favicon.ico`, and commit them.

## Adding a guide or use-case page

Copy an existing page in `public/guides/` or `public/use-cases/` to a new
directory and change its title, description, canonical, `og:url`, JSON-LD and
body. Then add it to `public/sitemap.xml`, `public/llms.txt` and the section's
index page, and link it from the home page if it should be found from there.
The check fails if the sitemap or `llms.txt` misses it, if the canonical does
not match its path, or if it links to a site outside `CITED_ORIGINS`. Each
fact from outside Desky in a guide cites its primary source in the page's
Sources list.

## Rollback

Revert the offending commit on `main`; the next convergence deploys the
previous page.

## Verify

The lane's smoke fetches `/`, checks the MCP endpoint is on it, fetches
`/favicon.svg`, checks that `/install.sh` is a shell script and that `/cli/`
answers. By hand:

```bash
curl -sI https://desky.work/ | grep -i content-security-policy
curl -s https://desky.work/robots.txt
curl -fsSL https://desky.work/install.sh | head -n 3
```

## The CLI installers

`install.sh` and `install.ps1` download the newest `desky-cli-v<version>`
GitHub release of `pullely/agentdesk` (`releases/latest`). If an install
fails with a 404, check that the release exists and has the archive for that
platform (`desky-<target>.tar.gz`, `desky-x86_64-pc-windows-msvc.zip`) and
`SHA256SUMS`; `.github/workflows/desky-cli.yml` publishes them when
`cli/Cargo.toml`'s version changes on main.

## Common failures

- **Build fails in `scripts/check.mjs`**: the message names the file and the
  rule (a missing meta tag, a broken link, a colour pair under 4.5:1). Fix
  the page, not the check.
- **Smoke fails right after a first deploy**: a brand-new workers.dev route
  can take minutes to resolve; the smoke retries for about 4.5 minutes.
