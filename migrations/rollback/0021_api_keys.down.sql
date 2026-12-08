-- Reverses 0021_api_keys.sql. Destroys every personal API key; agents using them get 401.
drop table if exists api_keys;
delete from _migrations where name = '0021_api_keys.sql';
