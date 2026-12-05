-- 280_slack_command_bindings: one /agent command per name, not per workspace (AD-40).
--
-- Context: agents
-- Epic: agentdesk-agent-bots — uq_slack_bindings_route (team, channel, trigger)
--       also covered /agent commands, whose channel is always '': a workspace
--       could hold only ONE command binding across all its agents, so a
--       second agent's "/agent newt" failed beside another's "/agent crm".
--       Commands are unique by name (uq_slack_bindings_command); channels
--       and DMs keep one agent each.

DROP INDEX IF EXISTS uq_slack_bindings_route;
CREATE UNIQUE INDEX IF NOT EXISTS uq_slack_bindings_route ON slack_bindings (team_id, channel_id, trigger) WHERE trigger <> 'command';
