SELECT
  (SELECT COUNT(*) FROM sessions   WHERE token_hash = 'expired-session-token') AS sessions,
  (SELECT COUNT(*) FROM link_codes WHERE code_hash  = 'expired-link-code')     AS link_codes,
  (SELECT COUNT(*) FROM states     WHERE user_id = 424242)                     AS states;
