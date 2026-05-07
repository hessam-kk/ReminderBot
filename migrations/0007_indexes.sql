-- Query indexes.
--
-- reminders was only indexed on (active, next_due), so every per-user list,
-- count and stats query was a full table scan.
CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders (user_id);
CREATE INDEX IF NOT EXISTS idx_reminders_user_due ON reminders (user_id, next_due);

-- The stats query joins done_history on reminder_id.
CREATE INDEX IF NOT EXISTS idx_done_history_reminder ON done_history (reminder_id);

-- Housekeeping queries: expired sessions and expired link codes.
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_link_codes_expires ON link_codes (expires_at);
