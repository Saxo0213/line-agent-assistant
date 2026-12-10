-- agent_jobs.provider_pinned: the provider of a LINE job came from a one-off `/agent <provider> <text>` prefix.
-- The provider router prefers the provider of a pinned job. Any other LINE job prefers the chat preference. Failover to other providers
-- still applies after the preferred one (docs/architecture/agent-cli-bridge.md). No row changes: existing jobs keep false.
ALTER TABLE agent_jobs ADD COLUMN provider_pinned boolean NOT NULL DEFAULT false;
