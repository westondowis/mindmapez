-- Reverses 0025_model_agent_capabilities.sql. Removes the per-model permission list; models keep working as chat-only.
alter table model_agents drop constraint if exists model_agents_capabilities_check;
alter table model_agents drop column if exists capabilities;
delete from _migrations where name = '0025_model_agent_capabilities.sql';
