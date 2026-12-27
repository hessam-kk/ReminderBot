-- Reminder for the schema-drift Done test. next_due is far in the past so
-- the press exercises the cycle-advance path regardless of run date.
INSERT OR REPLACE INTO reminders (id, user_id, title, interval_days, hour, minute, next_due, active, streak, best_streak, last_done_at, created_at)
  VALUES (777777, 515151, 'Drift done test', 7, 9, 0, 1700000000, 1, 0, 0, NULL, 1700000000);
