// D1 data access layer.

import type { D1Database } from "@cloudflare/workers-types";
import { DEFAULT_TZ, nextCycleOccurrence } from "./time";

export interface UserRow {
  id: number;
  chat_id: number;
  timezone: string;
  digest_sent_at: number;
  created_at: number;
  /** 1 when a human explicitly picked the timezone. */
  tz_explicit: number;
  /** Epoch seconds of the last `/web` login code issued to this user. */
  web_code_at: number;
}

export interface ReminderRow {
  id: number;
  user_id: number;
  title: string;
  interval_days: number;
  hour: number;
  minute: number;
  next_due: number;
  active: number;
  streak: number;
  best_streak: number;
  last_done_at: number | null;
  created_at: number;
}

export interface StateRow {
  user_id: number;
  state: string;
  data: string;
  updated_at: number;
}

const nowSec = () => Math.floor(Date.now() / 1000);

// Web user ids live in a reserved high range so they can never collide with
// Telegram user ids (which occupy the low range of `reminders.user_id`).
// Once a web account is linked to Telegram, its reminders move into the
// Telegram id space and this offset is no longer used for that account.
export const WEB_ID_BASE = 1_000_000_000_000_000;

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// ── web users (browser accounts, separate from Telegram users) ──────────────

export interface WebUserRow {
  id: number;
  username: string;
  password_hash: string;
  timezone: string;
  failed_attempts: number;
  locked_until: number | null;
  created_at: number;
  telegram_user_id: number | null;
  telegram_username: string | null;
  /** 1 when a human explicitly picked the timezone. */
  tz_explicit: number;
}

export async function createWebUser(db: D1Database, username: string, passwordHash: string): Promise<WebUserRow> {
  const created = nowSec();
  await db
    .prepare("INSERT INTO web_users (username, password_hash, created_at) VALUES (?, ?, ?)")
    .bind(username, passwordHash, created)
    .run();
  return {
    id: Number((await db.prepare("SELECT id FROM web_users WHERE username = ?").bind(username).first())?.id ?? 0),
    username,
    password_hash: passwordHash,
    timezone: "Asia/Tehran",
    failed_attempts: 0,
    locked_until: null,
    created_at: created,
    telegram_user_id: null,
    telegram_username: null,
    tz_explicit: 0,
  };
}

export async function getWebUserByUsername(db: D1Database, username: string): Promise<WebUserRow | null> {
  return db.prepare("SELECT * FROM web_users WHERE username = ?").bind(username).first<WebUserRow>();
}

export async function getWebUserById(db: D1Database, id: number): Promise<WebUserRow | null> {
  return db.prepare("SELECT * FROM web_users WHERE id = ?").bind(id).first<WebUserRow>();
}

export async function getWebUserByTelegram(db: D1Database, telegramUserId: number): Promise<WebUserRow | null> {
  return db.prepare("SELECT * FROM web_users WHERE telegram_user_id = ?").bind(telegramUserId).first<WebUserRow>();
}

export async function setWebUserTimezone(
  db: D1Database,
  id: number,
  tz: string,
  explicit = true
): Promise<void> {
  await db
    .prepare("UPDATE web_users SET timezone = ?, tz_explicit = ? WHERE id = ?")
    .bind(tz, explicit ? 1 : 0, id)
    .run();
}

/**
 * Record a failed login and lock the account once the threshold is reached.
 *
 * `threshold` is passed in rather than hard-coded so the policy lives with
 * the caller that owns it.
 */
export async function recordLoginFailure(
  db: D1Database,
  id: number,
  lockUntil: number,
  threshold: number
): Promise<void> {
  await db
    .prepare(
      `UPDATE web_users SET failed_attempts = failed_attempts + 1,
         locked_until = CASE WHEN failed_attempts + 1 >= ? THEN ? ELSE locked_until END
       WHERE id = ?`
    )
    .bind(threshold, lockUntil, id)
    .run();
}

export async function resetLoginFailures(db: D1Database, id: number): Promise<void> {
  await db.prepare("UPDATE web_users SET failed_attempts = 0, locked_until = NULL WHERE id = ?").bind(id).run();
}

/**
 * Forget the failure counter of an expired lock.
 *
 * Without this the counter only ever reset on a *successful* login, so a
 * single wrong password re-locked the account for another full lockout as
 * soon as the previous one expired, and failures spread over months
 * accumulated into a permanent lock.
 */
export async function clearExpiredLock(db: D1Database, id: number, now: number): Promise<void> {
  await db
    .prepare(
      "UPDATE web_users SET failed_attempts = 0, locked_until = NULL WHERE id = ? AND locked_until IS NOT NULL AND locked_until <= ?"
    )
    .bind(id, now)
    .run();
}

export async function createSession(db: D1Database, tokenHash: string, userId: number, expiresAt: number): Promise<void> {
  await db
    .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(tokenHash, userId, nowSec(), expiresAt)
    .run();
}

export async function getSessionUser(db: D1Database, tokenHash: string, now: number): Promise<WebUserRow | null> {
  return db
    .prepare(
      `SELECT w.* FROM sessions s JOIN web_users w ON w.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    )
    .bind(tokenHash, now)
    .first<WebUserRow>();
}

export async function deleteSession(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function deleteExpiredSessions(db: D1Database, now: number): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
}

// ── telegram <-> web linking ─────────────────────────────────────────────────

export interface LinkCodeRow {
  code_hash: string;
  web_user_id: number | null;
  telegram_user_id: number | null;
  telegram_username: string | null;
  created_at: number;
  expires_at: number;
}

export async function createLinkCode(
  db: D1Database,
  codeHash: string,
  webUserId: number | null,
  telegramUserId: number | null,
  telegramUsername: string | null,
  createdAt: number,
  expiresAt: number
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO link_codes (code_hash, web_user_id, telegram_user_id, telegram_username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .bind(codeHash, webUserId, telegramUserId, telegramUsername, createdAt, expiresAt)
    .run();
}

export async function getLinkCode(db: D1Database, codeHash: string): Promise<LinkCodeRow | null> {
  return db.prepare("SELECT * FROM link_codes WHERE code_hash = ?").bind(codeHash).first<LinkCodeRow>();
}

/**
 * Consume a link code. Returns true when this call is the one that removed
 * the row, i.e. when the caller won the race to redeem it.
 *
 * The boolean is what makes redemption atomic: two concurrent requests can
 * both read the code, but only one DELETE actually removes the row, and only
 * that one is allowed to proceed.
 */
export async function deleteLinkCode(db: D1Database, codeHash: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM link_codes WHERE code_hash = ?").bind(codeHash).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function deleteExpiredLinkCodes(db: D1Database, now: number): Promise<void> {
  await db.prepare("DELETE FROM link_codes WHERE expires_at <= ?").bind(now).run();
}

/**
 * Bind a web account to a Telegram account and move its reminders across, in
 * one transaction.
 *
 * The two writes have to succeed together. Doing them one after the other
 * left the account half-linked whenever the second one failed — for example
 * when the Telegram account was already connected to a different web account,
 * where the unique index rejected the link *after* the reminders had already
 * been moved, stranding them in the Telegram id space where the (still
 * unlinked) web account could no longer see them.
 *
 * `timezone` optionally carries a timezone to adopt on the Telegram side.
 */
export async function linkWebUserAndMigrate(
  db: D1Database,
  webUserId: number,
  telegramUserId: number,
  telegramUsername: string | null,
  timezone: { tz: string; explicit: boolean } | null
): Promise<number> {
  const statements = [
    db
      .prepare("UPDATE web_users SET telegram_user_id = ?, telegram_username = ? WHERE id = ?")
      .bind(telegramUserId, telegramUsername, webUserId),
    db
      .prepare("UPDATE reminders SET user_id = ? WHERE user_id = ?")
      .bind(telegramUserId, WEB_ID_BASE + webUserId),
  ];
  if (timezone) {
    statements.push(
      db
        .prepare("UPDATE users SET timezone = ?, tz_explicit = ? WHERE id = ?")
        .bind(timezone.tz, timezone.explicit ? 1 : 0, telegramUserId)
    );
  }
  const results = await db.batch(statements);
  return results[1]?.meta.changes ?? 0;
}

export async function linkWebUserToTelegram(
  db: D1Database,
  webUserId: number,
  telegramUserId: number,
  telegramUsername: string | null
): Promise<void> {
  await db
    .prepare("UPDATE web_users SET telegram_user_id = ?, telegram_username = ? WHERE id = ?")
    .bind(telegramUserId, telegramUsername, webUserId)
    .run();
}

// ── users ────────────────────────────────────────────────────────────────────

export async function getOrCreateUser(db: D1Database, userId: number, chatId?: number): Promise<UserRow> {
  const existing = await db.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<UserRow>();
  if (existing) {
    if (chatId && chatId !== existing.chat_id) {
      await db.prepare("UPDATE users SET chat_id = ? WHERE id = ?").bind(chatId, userId).run();
      existing.chat_id = chatId;
    }
    return existing;
  }
  const created = nowSec();
  const chat = chatId ?? userId;
  await db
    .prepare("INSERT INTO users (id, chat_id, timezone, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, chat, DEFAULT_TZ, created)
    .run();
  return {
    id: userId,
    chat_id: chat,
    timezone: DEFAULT_TZ,
    digest_sent_at: 0,
    created_at: created,
    tz_explicit: 0,
    web_code_at: 0,
  };
}

export async function getUser(db: D1Database, userId: number): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<UserRow>();
}

/**
 * Set a Telegram user's timezone.
 *
 * `explicit` marks the value as human-chosen. Linking a web account only
 * overwrites a timezone that was never chosen explicitly, so connecting the
 * two UIs can't silently undo a timezone the user picked on the other side.
 */
export async function setTimezone(
  db: D1Database,
  userId: number,
  tz: string,
  explicit = true
): Promise<void> {
  await db
    .prepare("UPDATE users SET timezone = ?, tz_explicit = ? WHERE id = ?")
    .bind(tz, explicit ? 1 : 0, userId)
    .run();
}

/** Record when the last `/web` login code was issued to a user. */
export async function setWebCodeAt(db: D1Database, userId: number, at: number): Promise<void> {
  await db.prepare("UPDATE users SET web_code_at = ? WHERE id = ?").bind(at, userId).run();
}

// ── daily digest ─────────────────────────────────────────────────────────────

export interface DigestReminder {
  id: number;
  title: string;
  next_due: number;
}

export interface DigestUser {
  id: number;
  chat_id: number;
  timezone: string;
  digest_sent_at: number;
  reminders: DigestReminder[];
}

/**
 * Every user with at least one active reminder, grouped with those reminders.
 * The "today" window is computed per user in JS because each user has their
 * own timezone.
 */
export async function getDigestUsers(db: D1Database): Promise<DigestUser[]> {
  const { results } = await db
    .prepare(
      `SELECT u.id, u.chat_id, u.timezone, u.digest_sent_at,
              r.id AS reminder_id, r.title, r.next_due
       FROM users u
       JOIN reminders r ON r.user_id = u.id AND r.active = 1
       ORDER BY u.id, r.next_due`
    )
    .all<{
      id: number;
      chat_id: number;
      timezone: string;
      digest_sent_at: number;
      reminder_id: number;
      title: string;
      next_due: number;
    }>();

  const byUser = new Map<number, DigestUser>();
  for (const row of results) {
    let user = byUser.get(row.id);
    if (!user) {
      user = {
        id: row.id,
        chat_id: row.chat_id,
        timezone: row.timezone,
        digest_sent_at: row.digest_sent_at,
        reminders: [],
      };
      byUser.set(row.id, user);
    }
    user.reminders.push({ id: row.reminder_id, title: row.title, next_due: row.next_due });
  }
  return [...byUser.values()];
}

/**
 * Atomically claim the digest for a local day.
 *
 * This is a compare-and-set on the value we read: only the invocation whose
 * `expectedSentAt` still matches the row may write the new timestamp. Two
 * overlapping cron runs therefore can't both send the same day's digest.
 *
 * `expectedSentAt` is the raw stored value (not a local-midnight epoch), so
 * the claim keeps working after the user changes timezone.
 */
export async function claimDigest(
  db: D1Database,
  userId: number,
  expectedSentAt: number,
  sentAt: number
): Promise<boolean> {
  const res = await db
    .prepare("UPDATE users SET digest_sent_at = ? WHERE id = ? AND digest_sent_at = ?")
    .bind(sentAt, userId, expectedSentAt)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

// ── conversation states ──────────────────────────────────────────────────────

export async function getState(db: D1Database, userId: number): Promise<StateRow | null> {
  return db.prepare("SELECT * FROM states WHERE user_id = ?").bind(userId).first<StateRow>();
}

export async function setState(
  db: D1Database,
  userId: number,
  state: string,
  data: Record<string, unknown>
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO states (user_id, state, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = excluded.updated_at`
    )
    .bind(userId, state, JSON.stringify(data), nowSec())
    .run();
}

export async function clearState(db: D1Database, userId: number): Promise<void> {
  await db.prepare("DELETE FROM states WHERE user_id = ?").bind(userId).run();
}

/** Drop abandoned multi-step conversations so they stop swallowing input. */
export async function clearStaleStates(db: D1Database, before: number): Promise<void> {
  await db.prepare("DELETE FROM states WHERE updated_at < ?").bind(before).run();
}

// ── webhook update de-duplication ────────────────────────────────────────────

/**
 * Claim a Telegram update for processing. Returns false when the same
 * update_id was already handled, which happens when Telegram redelivers an
 * update (the worker answered after Telegram gave up waiting, for example).
 */
export async function claimUpdate(db: D1Database, updateId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO update_log (update_id, created_at) VALUES (?, ?)")
    .bind(updateId, now)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Forget update ids that are old enough that Telegram won't resend them. */
export async function pruneUpdateLog(db: D1Database, before: number): Promise<void> {
  await db.prepare("DELETE FROM update_log WHERE created_at < ?").bind(before).run();
}

// ── rate limiting ────────────────────────────────────────────────────────────

/**
 * Count a hit against `key` and report whether the caller is still within
 * `max` hits per `windowSeconds`. Implemented as a single upsert so
 * concurrent requests can't race past the limit.
 */
export async function hitRateLimit(
  db: D1Database,
  key: string,
  windowSeconds: number,
  max: number,
  now: number
): Promise<boolean> {
  const expiredBefore = now - windowSeconds;
  const { results } = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END
       RETURNING count`
    )
    .bind(key, now, expiredBefore, expiredBefore)
    .all<{ count: number }>();
  return (results[0]?.count ?? 1) <= max;
}

/** Forget rate-limit buckets whose window has long closed. */
export async function pruneRateLimits(db: D1Database, before: number): Promise<void> {
  await db.prepare("DELETE FROM rate_limits WHERE window_start <= ?").bind(before).run();
}

// ── reminders ────────────────────────────────────────────────────────────────

export async function createReminder(
  db: D1Database,
  userId: number,
  title: string,
  intervalDays: number,
  hour: number,
  minute: number,
  nextDue: number,
  created: number
): Promise<ReminderRow> {
  const res = await db
    .prepare(
      "INSERT INTO reminders (user_id, title, interval_days, hour, minute, next_due, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(userId, title, intervalDays, hour, minute, nextDue, created)
    .run();
  return {
    id: Number(res.meta.last_row_id),
    user_id: userId,
    title,
    interval_days: intervalDays,
    hour,
    minute,
    next_due: nextDue,
    active: 1,
    streak: 0,
    best_streak: 0,
    last_done_at: null,
    created_at: created,
  };
}

export async function listReminders(
  db: D1Database,
  userId: number,
  limit: number,
  offset: number
): Promise<ReminderRow[]> {
  // limit/offset are internal constants — inline to avoid D1 binding quirks
  const { results } = await db
    .prepare(`SELECT * FROM reminders WHERE user_id = ? ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`)
    .bind(userId)
    .all<ReminderRow>();
  return results;
}

export async function countReminders(db: D1Database, userId: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS c FROM reminders WHERE user_id = ?")
    .bind(userId)
    .first<{ c: number }>();
  return row?.c ?? 0;
}

export async function getReminder(db: D1Database, id: number): Promise<ReminderRow | null> {
  return db.prepare("SELECT * FROM reminders WHERE id = ?").bind(id).first<ReminderRow>();
}

export async function deleteReminder(db: D1Database, id: number): Promise<void> {
  // Both statements in one batch, so a partial failure can't leave orphaned
  // history rows behind.
  await db.batch([
    db.prepare("DELETE FROM done_history WHERE reminder_id = ?").bind(id),
    db.prepare("DELETE FROM reminders WHERE id = ?").bind(id),
  ]);
}

export interface MarkDoneResult extends ReminderRow {
  /** True when the completion was ignored because it repeated a recent one. */
  duplicate: boolean;
}

/** A repeat completion inside this window counts as the same completion. */
const DONE_DEDUPE_SECONDS = 3600;

export async function markDone(db: D1Database, id: number, now: number, tz: string): Promise<MarkDoneResult> {
  const r = await getReminder(db, id);
  if (!r) throw new Error("reminder not found");

  // The same reminder is reachable from the digest and from the due
  // notification, so a second tap a moment later must not count twice.
  if (r.last_done_at !== null && now - r.last_done_at < DONE_DEDUPE_SECONDS) {
    return { ...r, duplicate: true };
  }

  // The next occurrence is derived from the reminder's own due date, so the
  // recurring cycle keeps its original phase even when the completion (or
  // the delivery) happens late.
  const nextDue = nextCycleOccurrence(tz, r.hour, r.minute, r.next_due, r.interval_days, now);
  await db
    .prepare(
      "UPDATE reminders SET streak = streak + 1, best_streak = MAX(best_streak, streak + 1), last_done_at = ?, next_due = ? WHERE id = ?"
    )
    .bind(now, nextDue, id)
    .run();
  await db.prepare("INSERT INTO done_history (reminder_id, done_at) VALUES (?, ?)").bind(id, now).run();
  return {
    ...r,
    streak: r.streak + 1,
    best_streak: Math.max(r.best_streak, r.streak + 1),
    last_done_at: now,
    next_due: nextDue,
    duplicate: false,
  };
}

export async function snooze(db: D1Database, id: number, until: number): Promise<void> {
  await db.prepare("UPDATE reminders SET next_due = ? WHERE id = ?").bind(until, id).run();
}

export async function advanceNextDue(db: D1Database, id: number, nextDue: number): Promise<void> {
  await db.prepare("UPDATE reminders SET next_due = ? WHERE id = ?").bind(nextDue, id).run();
}

export async function toggleActive(db: D1Database, id: number): Promise<number> {
  const r = await getReminder(db, id);
  if (!r) return 0;
  const next = r.active ? 0 : 1;
  await db.prepare("UPDATE reminders SET active = ? WHERE id = ?").bind(next, id).run();
  return next;
}

export async function updateInterval(db: D1Database, id: number, days: number, nextDue: number): Promise<void> {
  await db
    .prepare("UPDATE reminders SET interval_days = ?, next_due = ? WHERE id = ?")
    .bind(days, nextDue, id)
    .run();
}

export async function deactivate(db: D1Database, id: number): Promise<void> {
  await db.prepare("UPDATE reminders SET active = 0 WHERE id = ?").bind(id).run();
}

export async function getDueReminders(db: D1Database, now: number): Promise<ReminderRow[]> {
  // Only reminders that belong to a Telegram user: a web-only account has no
  // chat to deliver to, and without this join its reminders would be
  // re-fetched on every tick forever.
  const { results } = await db
    .prepare(
      `SELECT r.* FROM reminders r JOIN users u ON u.id = r.user_id
       WHERE r.active = 1 AND r.next_due <= ?`
    )
    .bind(now)
    .all<ReminderRow>();
  return results;
}

// ── stats ────────────────────────────────────────────────────────────────────

export interface Stats {
  totalCount: number;
  activeCount: number;
  totalDone: number;
  bestStreak: number;
  topStreaks: { title: string; streak: number }[];
  upcoming: { id: number; title: string; next_due: number }[];
}

export async function stats(db: D1Database, userId: number, now: number): Promise<Stats> {
  // Independent reads — issue them together instead of one after another.
  const [totalRow, activeRow, doneRow, bestRow, top, upcoming] = await Promise.all([
    db
      .prepare("SELECT COUNT(*) AS c FROM reminders WHERE user_id = ?")
      .bind(userId)
      .first<{ c: number }>(),
    db
      .prepare("SELECT COUNT(*) AS c FROM reminders WHERE user_id = ? AND active = 1")
      .bind(userId)
      .first<{ c: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM done_history dh JOIN reminders r ON r.id = dh.reminder_id WHERE r.user_id = ?"
      )
      .bind(userId)
      .first<{ c: number }>(),
    db
      .prepare("SELECT COALESCE(MAX(best_streak), 0) AS m FROM reminders WHERE user_id = ?")
      .bind(userId)
      .first<{ m: number }>(),
    db
      .prepare("SELECT title, streak FROM reminders WHERE user_id = ? AND active = 1 ORDER BY streak DESC LIMIT 3")
      .bind(userId)
      .all<{ title: string; streak: number }>(),
    db
      .prepare(
        "SELECT id, title, next_due FROM reminders WHERE user_id = ? AND active = 1 AND next_due > ? ORDER BY next_due ASC LIMIT 3"
      )
      .bind(userId, now)
      .all<{ id: number; title: string; next_due: number }>(),
  ]);
  return {
    totalCount: totalRow?.c ?? 0,
    activeCount: activeRow?.c ?? 0,
    totalDone: doneRow?.c ?? 0,
    bestStreak: bestRow?.m ?? 0,
    topStreaks: top.results,
    upcoming: upcoming.results,
  };
}