-- Local day (epoch of the user's local midnight) for which the daily
-- "today's reminders" digest was last sent. 0 = never.
ALTER TABLE users ADD COLUMN digest_sent_at INTEGER NOT NULL DEFAULT 0;
