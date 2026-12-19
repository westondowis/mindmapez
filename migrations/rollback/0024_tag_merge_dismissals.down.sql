-- Reverses 0024_tag_merge_dismissals.sql (previously dismissed groups will be flagged again).
drop table if exists tag_merge_dismissals;
delete from _migrations where name = '0024_tag_merge_dismissals.sql';
