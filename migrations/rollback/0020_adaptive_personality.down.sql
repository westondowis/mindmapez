-- Manual rollback for 0020_adaptive_personality.sql (not auto-applied).
alter table user_settings drop constraint if exists user_settings_mirroring_check;
alter table user_settings drop column if exists mirroring_intensity;
alter table user_settings drop column if exists style_turn_count;
alter table user_settings drop column if exists style_removed_json;
alter table user_settings drop column if exists style_excerpts_json;
alter table user_settings drop column if exists signature_phrases_json;
delete from _migrations where name = '0020_adaptive_personality.sql';
