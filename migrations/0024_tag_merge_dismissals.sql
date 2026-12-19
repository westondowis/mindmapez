-- Remembers "keep both" decisions from the tag duplicate review. The signature is the sorted list of spellings,
-- so adding a new variant later brings the group back for review. Additive and idempotent.
create table if not exists tag_merge_dismissals (
  user_id     text not null,
  signature   text not null,
  created_at  timestamptz not null default now(),
  primary key (user_id, signature)
);
