-- Expired sessions, expired link codes and stale states that the cron
-- housekeeping is expected to remove.
INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at)
  VALUES ('expired-session-token', 424242, 0, 1);
INSERT OR REPLACE INTO link_codes (code_hash, web_user_id, telegram_user_id, telegram_username, created_at, expires_at)
  VALUES ('expired-link-code', NULL, 424242, NULL, 0, 1);
INSERT OR REPLACE INTO states (user_id, state, data, updated_at)
  VALUES (424242, 'title', '{}', 0);
