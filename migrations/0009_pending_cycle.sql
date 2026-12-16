-- The cycle the cron last notified for.
--
-- Cron advances next_due to the following cycle at send time (so it never
-- re-fires the same reminder every 5 minutes). Without recording which cycle
-- was notified, a Done tap anchored on the already-advanced next_due and
-- skipped a whole occurrence. pending_cycle_due holds the notified cycle's
-- due epoch; markDone / interval edits anchor on it when present and clear
-- it. NULL = no outstanding (unacknowledged) notification.
ALTER TABLE reminders ADD COLUMN pending_cycle_due INTEGER;
