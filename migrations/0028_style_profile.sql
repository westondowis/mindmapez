-- Structured voice profile (traits, negative rules, quotes) replaces the learned phrase chips, and an opt-in for
-- learning from imported reference files. Legacy phrase columns stay in place and are no longer written.
alter table user_settings add column if not exists style_profile_json jsonb not null default '{}'::jsonb;
alter table user_settings add column if not exists style_include_imports boolean not null default false;
