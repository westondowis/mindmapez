-- Adaptive personality: learned phrases, verbatim excerpts, turn counter and mirroring level (voice_style_profile already exists).
alter table user_settings add column if not exists signature_phrases_json jsonb not null default '[]'::jsonb;
alter table user_settings add column if not exists style_excerpts_json jsonb not null default '[]'::jsonb;
alter table user_settings add column if not exists style_removed_json jsonb not null default '[]'::jsonb;
alter table user_settings add column if not exists style_turn_count integer not null default 0;
alter table user_settings add column if not exists mirroring_intensity text not null default 'natural';
do $$ begin
  alter table user_settings add constraint user_settings_mirroring_check check (mirroring_intensity in ('off', 'subtle', 'natural'));
exception when duplicate_object then null; end $$;
