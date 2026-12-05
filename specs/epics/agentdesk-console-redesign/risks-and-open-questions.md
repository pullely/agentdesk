# agentdesk-console-redesign — risks and open questions

1. **Every page changes at once in CR1.** Tokens are global, so Settings,
   Billing and onboarding re-colour too. Mitigation: CR1 changes tokens and
   shared primitives only, and the stage check walks every route in both
   themes before merge to prod.
2. **Prototype figures without data.** "Waiting for approval", "Failed runs"
   and AI rewrite have no API. Decided: left out (design §5). Open: add a
   runs summary endpoint in a later epic.
3. **Brand.** The look follows Cloudflare's dashboard conventions; the
   product keeps its own name and logo, and no third-party marks are used.
4. **Removing the wizard.** Creating an agent no longer asks for the channel
   up front. Decided: the builder's "Where it answers" section shows "Decide
   later" until set, and Publish names the trigger, so nothing goes live
   unnoticed.
5. **Inter metrics.** Inter is wider than Lato; tables were checked at
   1360px in the prototype, and the description column is capped.
