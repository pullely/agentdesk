import type { MigrationManifest } from "./types.js";

export const manifest: MigrationManifest = {
  version: 1,
  migrations: [
    {
      id: "000_control_baseline",
      context: "control",
      path: "000_control/up.sql",
      checksum:
        "c7f11499fa82d6fd2baa1af7fc75eeb73cd7be252af2e56841509c66001d638b",
      description:
        "Baseline control migration — creates the migration tracking schema",
    },
    {
      id: "010_identity_core",
      context: "identity",
      path: "010_identity_core/up.sql",
      checksum:
        "e8275904e2c60c42c6c977c208acd857086c6b93b35f552fd10e41ca16607872",
      description:
        "Identity persistence foundation — users, auth identities, login challenges, sessions",
    },
    {
      id: "020_membership_core",
      context: "membership",
      path: "020_membership_core/up.sql",
      checksum:
        "857bbac3e351b71a2549e6639127611e0918a16a6efe94fe0edb8d12dc7392d5",
      description:
        "Membership persistence foundation — organizations, members, invitations, role assignments",
    },
    {
      id: "030_events_audit_core",
      context: "events",
      path: "030_events_audit_core/up.sql",
      checksum:
        "13c451ca150371f301a85c3a00b36689a6108f31da05c8d1a3fa64b3b1b6bfb4",
      description:
        "Events/audit persistence foundation — canonical event log and audit entry projections",
    },
    {
      id: "040_projects_core",
      context: "projects",
      path: "040_projects_core/up.sql",
      checksum:
        "f40bd14d98f399f0a0cfb6f82a5ac7be31792c74950e597bc90ffe6a6ead3949",
      description:
        "Projects persistence foundation — projects and environments tables with tenant isolation",
    },
    {
      id: "050_identity_security_events",
      context: "identity",
      path: "050_identity_security_events/up.sql",
      checksum:
        "e97f0dc7d4e7f3e246bbdd80f041a64a178949281e30c9e94ceb8a64d9472009",
      description:
        "Identity-owned security-event source facts — pre-organization user activity log",
    },
    {
      id: "060_identity_api_keys",
      context: "identity",
      path: "060_identity_api_keys/up.sql",
      checksum:
        "9adceb6281c2f88449415dceba7f387e16591ffbc115d6199a5efce4acf92aff",
      description:
        "Identity-owned service principals and API keys — org-bound automation actors and credential persistence",
    },
    {
      id: "070_config_settings_flags",
      context: "config",
      path: "070_config_settings_flags/up.sql",
      checksum:
        "0996c9c8e483b1aff84a2b17e4176eaa21316f3c9834070eaee78c23c0b18a48",
      description:
        "Config persistence foundation — scoped settings, feature flags, and secret metadata",
    },
    {
      id: "080_webhooks_core",
      context: "webhooks",
      path: "080_webhooks_core/up.sql",
      checksum:
        "c9157f4836d229b73dd3918b0b090fc776e0ba73727a876e37a2b6c1b098a38a",
      description:
        "Webhook persistence foundation — endpoints, subscriptions, and delivery attempts",
    },
    {
      id: "090_webhooks_delivery",
      context: "webhooks",
      path: "090_webhooks_delivery/up.sql",
      checksum:
        "79ea5500c1e5dff36f70ad6a3f63f4335c1423c4695ca0ac5b60942d6f20cce4",
      description:
        "Webhook delivery runtime — fixes event_id type, adds dispatch cursor and delivery indexes",
    },
    {
      id: "100_metering_foundation",
      context: "metering",
      path: "100_metering_foundation/up.sql",
      checksum:
        "f5448db51935ade1fab8670a27c1104d20b07d0003608550d1749a013f0ac6b9",
      description:
        "Metering persistence foundation — usage records, rollups, quota definitions, and quota violations",
    },
    {
      id: "110_billing_foundation",
      context: "billing",
      path: "110_billing_foundation/up.sql",
      checksum:
        "446e002fada272b2488c745eb855f49685e7f9899297c8df7e39f25ad591e06f",
      description:
        "Billing persistence foundation — provider-neutral plans, billing customers, subscriptions, invoices, and entitlements",
    },
    {
      id: "120_notifications_core",
      context: "notifications",
      path: "120_notifications_core/up.sql",
      checksum:
        "ca99fc52528d2697885776096ee0d0b2b46cab6c18ca37cfc6e46ed4cf0b4d59",
      description:
        "Notifications persistence foundation — preferences, notifications, attempts, suppressions",
    },
    {
      id: "130_webhook_secret_rotation_grace",
      context: "webhooks",
      path: "130_webhook_secret_rotation_grace/up.sql",
      checksum:
        "de5929da0705b34ae3ac94ce978705c857d232997f553ed4abd92996b9ba8134",
      description:
        "Dual-secret rotation window — adds previous_secret_{ciphertext,version,expires_at} for grace-period delivery signing",
    },
    {
      id: "140_support_action_records",
      context: "support",
      path: "140_support_action_records/up.sql",
      checksum:
        "4379358a3692ebc734c1125c3d21c00c023185f42572351d7366f3292388b4b3",
      description:
        "Support persistence foundation — append-only audited support-action ledger owned by the admin-support worker",
    },
    {
      id: "150_entitlement_decision_observations",
      context: "billing",
      path: "150_entitlement_decision_observations/up.sql",
      checksum:
        "51950b97f41b5b03107cf1414a068e5d2a82901331f00687aa647139f40043d5",
      description:
        "Entitlement-decision observability — append-only, counts-only observation table (org × entitlement key × outcome) owned by the billing context",
    },
    {
      id: "160_identity_user_last_org",
      context: "identity",
      path: "160_identity_user_last_org/up.sql",
      checksum:
        "ebfead333c9a5ccfdc782744eef2911ae9c63c70358a8fccecbd8b545a851806",
      description:
        "Per-user last-viewed organization preference (nullable slug hint on identity_users) backing the console's cross-device default landing",
    },
    {
      id: "170_membership_org_parent",
      context: "membership",
      path: "170_membership_org_parent/up.sql",
      checksum:
        "33e280e66b1752832a434fb122d41733e1c325faa443e819a8b402ca63995581",
      description:
        "Optional parent-organization pointer (nullable parent_org_id on membership_organizations) — the dormant seam for the saas-multi-org-billing epic; NULL = standalone, no behavior change",
    },
    {
      id: "180_integrations_foundation",
      context: "integrations",
      path: "180_integrations_foundation/up.sql",
      checksum:
        "f0a65edf90d7d63349628335ca80ddf825555b1686c4873aa4f75ab633b8f2bd",
      description:
        "Integrations persistence foundation (IG0, dormant) — provider-agnostic connections, GitHub installation facts, repo links with branch→environment maps, the durable inbound-delivery inbox, and the encrypted installation-token cache",
    },
    {
      id: "190_integrations_delivery_attribution",
      context: "integrations",
      path: "190_integrations_delivery_attribution/up.sql",
      checksum:
        "b5ffe67f60e3486b9c733146c375341e757145b5d4381475256f1399328d81a0",
      description:
        "Connection pointer on the inbound-delivery inbox (nullable connection_id + partial index) — lets the per-connection delivery log scope precisely; attributed by the IG2 cron drain",
    },
    {
      id: "200_agents_foundation",
      context: "agents",
      path: "200_agents_foundation/up.sql",
      checksum:
        "d6143fd9861442a108d11b8f6356fe0827ff757929105da486b0cede918ffa71",
      description:
        "agentdesk agent bots foundation (AD-2) — per-org vault keys and envelope-encrypted secrets, BYOK model keys, bot profiles and versioned configs, Slack installations and bindings, MCP connector servers, grants and user tokens, agent runs and their steps",
    },
    {
      id: "210_agents_binding_runs",
      context: "agents",
      path: "210_agents_binding_runs/up.sql",
      checksum:
        "597ff4b73a947136ef1f691369b9ccf74316f9b789163469772d688d5d649dcb",
      description:
        "Slack bindings say which version a channel runs (draft | published) instead of an environment (AD-14); env kept in step for compatibility",
    },
    {
      id: "220_connectors_oauth",
      context: "agents",
      path: "220_connectors_oauth/up.sql",
      checksum:
        "e40343b456f25165606a8d243d27c66fe4783d6005ee48680b88309f8c53726e",
      description:
        "OAuth 2.1 connectors (AD-9): the client agentdesk registered with each connector's authorization server, and authorizations in flight (state, PKCE verifier, Slack user)",
    },
    {
      id: "230_slack_agent_apps",
      context: "agents",
      path: "230_slack_agent_apps/up.sql",
      checksum:
        "b9476613e43da478b5bb5caa5590ee0c0c426bafa6b9769e4578686d01087687",
      description:
        "An agent's own Slack app (AD-17): its OAuth client and signing secret (vault ids), created with a configuration token or by hand",
    },
    {
      id: "240_agents_quota_notices",
      context: "agents",
      path: "240_agents_quota_notices/up.sql",
      checksum:
        "7a865e52c648a662ecb6ba258b5c0a9d1f0fa28ebff5184fbaf7209267510731",
      description:
        "One over-plan notice per Slack user per month (AD-19)",
    },
    {
      id: "250_agent_mcp",
      context: "agents",
      path: "250_agent_mcp/up.sql",
      checksum:
        "9fc062dbfb7b4596bcff6fa8ca0d8f5aa10c2731d1aad3227c2d054fbd77258a",
      description:
        "Agents over MCP (AD-20): connected clients and the agents each may act as, per-agent MCP capabilities, the agent_inbox metadata index, ask-first approvals, and the client on each run",
    },
    {
      id: "260_agent_mcp_oauth",
      context: "agents",
      path: "260_agent_mcp_oauth/up.sql",
      checksum:
        "73f0507d75fc2a10e41481a29e19f395a2d1f400c0ca9f43748729a0fbd4edb3",
      description:
        "OAuth 2.1 for MCP clients (AD-21): registered client apps, consent requests, one-use codes, and access/refresh tokens — all hashed",
    },
    {
      id: "270_agent_mcp_builder",
      context: "agents",
      path: "270_agent_mcp_builder/up.sql",
      checksum:
        "331d265ac86338c01de70aca825aa6582508348bb91887324ef5a122716dee5a",
      description:
        "Building agents over MCP (AD-38): the builder permission on an MCP connection, and edited_via on a draft edited over MCP",
    },
    {
      id: "280_slack_command_bindings",
      context: "agents",
      path: "280_slack_command_bindings/up.sql",
      checksum:
        "25dbef303b24798e0bd598c1f2b88cd036a647b14caa6ad6cf7a58b8497013f0",
      description:
        "One /agent command per name, not per workspace (AD-40): the route index no longer covers command bindings",
    },
    {
      id: "290_agent_prompts",
      context: "agents",
      path: "290_agent_prompts/up.sql",
      checksum:
        "a5c934184761c10f053e3834248f1f49409fb91c188c70712cd9039f61ca433c",
      description:
        "Questions with buttons (AD-42): a prompt is answered once, by someone allowed, before it expires, and the answer goes to whoever asked",
    },
    {
      id: "300_agent_mcp_builder_calls",
      context: "agents",
      path: "300_agent_mcp_builder_calls/up.sql",
      checksum:
        "a9b4f0c982a0c27e84d108c5c4bcadda0af3eba095809545015a6334540994ec",
      description:
        "A per-connection limit on building agents over MCP (AD-45): builder calls that change or run something, counted per minute",
    },
    {
      id: "310_slack_admin_links",
      context: "agents",
      path: "310_slack_admin_links/up.sql",
      checksum:
        "2c903ae8d70e905511adc804535d2ae5f59fef1d8ff5fc1d3497fd3a586a052b",
      description:
        "Slack accounts linked to agentdesk people, one-time link tickets, and each org's private management channel (SR-2)",
    },
    {
      id: "320_mcp_approval_cards",
      context: "agents",
      path: "320_mcp_approval_cards/up.sql",
      checksum:
        "3e2091f36acccab172fce45184eadc8f9d5ca7b388eeb43bfbd612ac7b8e64ce",
      description:
        "Where an MCP approval's card was posted in the management channel, and how it was decided (SR-3)",
    },
    {
      id: "330_mcp_org_approvals",
      context: "agents",
      path: "330_mcp_org_approvals/up.sql",
      checksum:
        "50ca63e8c54562b63f882cff906990f46ecf909670216f234c82c55c5d3e3820",
      description:
        "Org-level MCP approvals (a creation has no agent yet: project_id nullable, table rebuilt) and connections that may create agents without asking (SR-4)",
    },
    {
      id: "340_agent_relays",
      context: "agents",
      path: "340_agent_relays/up.sql",
      checksum:
        "1a6403b7046b48a74d4b302a135c66c38f3f3bd04b93fc3dc11418dee8ab16f1",
      description:
        "Relays (a Claude session's thread in Slack as an agent) and their events; slack_bindings rebuilt to allow trigger 'relay' (SR-5)",
    },
    {
      id: "350_agent_relay_cursor",
      context: "agents",
      path: "350_agent_relay_cursor/up.sql",
      checksum:
        "33d55deadcdd674e9d355be342f6f7f2c3aa1f425113aa126664c9c32c3fc53b",
      description:
        "What wait has already handed out per relay, so a resumed session picks up where the last stopped (SR-6)",
    },
    {
      id: "360_agent_prompt_care",
      context: "agents",
      path: "360_agent_prompt_care/up.sql",
      checksum:
        "a13f8c4cf9d5a78ed3e1a794d8fcc1d7317095bef1538dc1760659603162e92f",
      description:
        "One reminder DM per question left open, and a relay question's expiry noted once (SR-7)",
    },
    {
      id: "370_free_plan_projects_15",
      context: "billing",
      path: "370_free_plan_projects_15/up.sql",
      checksum:
        "336a2167ce855b42e865baf6d6e8e7a21014f60f9be768969e48ab6795e1c318",
      description:
        "Free plan holds 15 agents: raise materialized limit.projects rows from 3 (AD-47)",
    },
    {
      id: "380_agent_avatars",
      context: "agents",
      path: "380_agent_avatars/up.sql",
      checksum:
        "dc0a11c64a9e7a8ff3df873afbf9d691d1cd95c345f549acc31c5f6e5a9c5e0b",
      description:
        "An agent's uploaded avatar, served at the public avatar path (AD-48)",
    },
    {
      id: "390_agent_datastore",
      context: "agents",
      path: "390_agent_datastore/up.sql",
      checksum:
        "3d04a596cc7fd40a9fcab70159dcea9a240b2257beefeacdfa1c98b3bf42e08a",
      description:
        "The catalog of an agent's datastore: its stores and a usage summary (DS-3)",
    },
    {
      id: "400_mcp_store_capabilities",
      context: "agents",
      path: "400_mcp_store_capabilities/up.sql",
      checksum:
        "86ecf60bbd8932edc22675bfc4a0e727dbeb2fedf6e73c68d17bf2dedfdef522",
      description:
        "MCP capabilities store.read and store.write (DS-5)",
    },
    {
      id: "410_agent_store_shares",
      context: "agents",
      path: "410_agent_store_shares/up.sql",
      checksum:
        "f212e889f91b7ab8f4ab1ef388a4dc010e4a47319009cac62d3621de9e43f46f",
      description:
        "Sharing an agent's store with another agent of the org (DS-7)",
    },
    {
      id: "420_agent_store_schemas",
      context: "agents",
      path: "420_agent_store_schemas/up.sql",
      checksum:
        "1f76b542e7f76171d8c2e9c9b45ac113e0b4813c18b9520ed8ff3cb3742a566d",
      description:
        "A JSON Schema per agent store, with its version (DS-9)",
    },
    {
      id: "430_agent_store_watches",
      context: "agents",
      path: "430_agent_store_watches/up.sql",
      checksum:
        "d4f19dd8d6d1fb48b0afe283f9a98f9a6d5763864812eb24343a330b49681a05",
      description:
        "Relays watching agent stores; relay events of kind store (DS-10)",
    },
    {
      id: "440_agent_jobs",
      context: "agents",
      path: "440_agent_jobs/up.sql",
      checksum:
        "617cf7515127017cf17418275c505996b2830b54438701be0a831f61303e1234",
      description:
        "An agent's jobs, their write-only secrets, fires and inbound webhooks (JB-3)",
    },
    {
      id: "450_mcp_job_capabilities",
      context: "agents",
      path: "450_mcp_job_capabilities/up.sql",
      checksum:
        "db2c0a53b137083a141cc8545a98d55c3095a09d20b72026253fb1e84f5039ad",
      description:
        "MCP capabilities jobs.read, jobs.write and jobs.run (JB-7)",
    },
    {
      id: "460_relay_job_events",
      context: "agents",
      path: "460_relay_job_events/up.sql",
      checksum:
        "c69b6d6791695a3e12bb04d0d75a7256023b761c030990b9baa7539e2ffac3e7",
      description:
        "Relay events of kind job: a job's relay action wakes a waiting session (JB-10)",
    },
    {
      id: "470_agent_runs_job",
      context: "agents",
      path: "470_agent_runs_job/up.sql",
      checksum:
        "4a7799e271e4d5974ce51e5140ab4a50828a3deeb2b0db15576055e139f3d927",
      description:
        "Agent runs started by a job: source job, the fire id, and timed_out (JB-11)",
    },
    {
      id: "480_identity_cli_device_grants",
      context: "identity",
      path: "480_identity_cli_device_grants/up.sql",
      checksum:
        "14b5d37372e7e08b7e6772cad0d92dc147ffbac5eacd7a52ad4574df3f3cd2fc",
      description:
        "Device grants for the desky CLI sign-in: user code, approval, one-time redemption (CLI-1)",
    },
  ],
};
