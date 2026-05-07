-- Explicit timezone markers + /web code throttling.
--
-- tz_explicit records that a human deliberately picked the timezone. The link
-- flow uses it so connecting a web account never silently overwrites a
-- timezone the user chose on the other side.
ALTER TABLE users ADD COLUMN tz_explicit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE web_users ADD COLUMN tz_explicit INTEGER NOT NULL DEFAULT 0;

-- Epoch seconds of the last `/web` login code issued to this user.
ALTER TABLE users ADD COLUMN web_code_at INTEGER NOT NULL DEFAULT 0;
