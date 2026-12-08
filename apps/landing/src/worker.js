// desky.work is static: Workers static assets serve every file in public/
// before this script runs. The script only sees requests that match no file,
// and hands them back to the assets binding, which answers with 404.html
// (`not_found_handling` in wrangler.jsonc). It exists because the
// cloudflare-workers-assets-turbo composition deploys a Worker entrypoint.
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
