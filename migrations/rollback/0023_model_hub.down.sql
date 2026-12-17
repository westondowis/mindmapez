-- Reverses 0023_model_hub.sql. Drops every connected model and its chat transcripts (chat memories stay).
drop table if exists hub_messages;
drop table if exists hub_chats;
drop table if exists model_agents;
delete from connectors where kind = 'model_agent';
alter table connectors drop constraint if exists connectors_kind_check;
alter table connectors add constraint connectors_kind_check check (kind in ('mcp_static'));
delete from _migrations where name = '0023_model_hub.sql';
