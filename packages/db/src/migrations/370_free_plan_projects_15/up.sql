-- 370_free_plan_projects_15: the free plan holds 15 agents (AD-47).
--
-- Context: billing
-- Epic: agentdesk-agent-bots — a project is an agent. The free plan's
--       limit.projects rose from 3 to 15 in the plan catalog; rows already
--       materialized for orgs on free keep 3 until a plan is reassigned, so
--       raise them here. Only plan-derived rows at the old free value move:
--       per-org overrides and other plans' rows are left alone.

UPDATE billing_entitlements
   SET limit_value = 15,
       updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE entitlement_key = 'limit.projects'
   AND source = 'plan'
   AND limit_value = 3;
