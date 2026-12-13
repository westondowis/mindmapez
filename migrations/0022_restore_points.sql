create table if not exists mind_restore_points (
  id text primary key, user_id text not null references user_settings(user_id) on delete cascade,
  created_at timestamptz not null default now(), snapshot text not null
);
create index if not exists mind_restore_points_user_idx on mind_restore_points(user_id, created_at desc);
alter table memories add column if not exists capture_request_id text;
create unique index if not exists memory_capture_request_idx on memories(user_id,capture_request_id) where capture_request_id is not null;
