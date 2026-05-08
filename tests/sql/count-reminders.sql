SELECT
  (SELECT COUNT(*) FROM reminders WHERE user_id IN (515151, -100123456)) AS reminders,
  (SELECT COUNT(*) FROM states   WHERE user_id IN (515151, -100123456)) AS states;
