-- A reminder that belongs to a different Telegram user.
-- The id is explicit so the test can address it in a callback.
INSERT OR REPLACE INTO reminders (id, user_id, title, interval_days, hour, minute, next_due, active, streak, best_streak, created_at)
  VALUES (999999, 999999, 'Not yours', 7, 9, 0, 1794542400, 1, 0, 0, 1794542400);
