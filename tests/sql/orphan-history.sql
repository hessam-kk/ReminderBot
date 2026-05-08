SELECT COUNT(*) AS orphan_history FROM done_history dh WHERE dh.reminder_id NOT IN (SELECT id FROM reminders);
