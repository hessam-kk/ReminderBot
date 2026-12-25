SELECT COUNT(*) AS c FROM done_history dh JOIN reminders r ON r.id = dh.reminder_id WHERE r.user_id = 515151;
