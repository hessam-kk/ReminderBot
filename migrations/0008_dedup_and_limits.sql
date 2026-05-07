-- Webhook update de-duplication.
--
-- Telegram may deliver the same update more than once. Claiming the update_id
-- before processing keeps a redelivery from counting a completion twice.
CREATE TABLE IF NOT EXISTS update_log (
  update_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- Lightweight rate limiting for the public auth endpoints.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits (window_start);
