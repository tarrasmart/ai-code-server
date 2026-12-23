-- The last time a device's token was used, at most once a day.
-- A guest phone idle for 30 days stops counting towards the 3 phones that hold an account's Pro. Rows from before this
-- migration count from the migration time, so no phone loses its place because the column is new.
ALTER TABLE devices ADD COLUMN last_used_at INTEGER;

UPDATE devices SET last_used_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
