-- Per-model permissions chosen when a key is added (v6.8.0): which channels the model may be used on.
-- Existing rows get ['chat'], which matches what they could already do. Additive and idempotent.
-- Reverse with migrations/rollback/0025_model_agent_capabilities.down.sql (not auto-applied).
alter table model_agents add column if not exists capabilities text[] not null default array['chat']::text[];
alter table model_agents drop constraint if exists model_agents_capabilities_check;
alter table model_agents add constraint model_agents_capabilities_check
  check (cardinality(capabilities) > 0 and capabilities <@ array['chat', 'voice']::text[]);
