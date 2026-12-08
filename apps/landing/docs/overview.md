# landing

The desky.work landing page, a static page on Workers + Static Assets

Part of the Desky runtime: a Cloudflare Worker serving static assets,
deployed per environment (`stage`, `prod`; `dev` is verify-only) as
`agentdesk-landing-stage` and `agentdesk-landing-prod`.

## Depends on

- (none)

## Depended on by

- (none). The custom domain `desky.work` is attached to the prod Worker
  separately (`infra/terraform/cloudflare-domain`).
