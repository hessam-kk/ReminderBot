// Daily "today's reminders" digest.
//
// Sent once per user, at 00:05 local time, listing every reminder due that day
// as an inline button (tapping one opens the reminder's management view). Each
// user has their own timezone, so the window is derived per user;
// `users.digest_sent_at` stores the local midnight of the last digest so the
// every-5-minutes cron can't send it twice (and can still catch up after a
// delayed invocation).

import type { Env } from "./types";
import { claimDigest, getDigestUsers, type DigestReminder } from "./db";
import { escapeHtml, sendMessage } from "./telegram";
import { truncate, type InlineKeyboardMarkup } from "./keyboards";
import { formatDayLabel, localMidnightEpoch, localTimeAt, nextOccurrence, pad2, sameLocalDay } from "./time";
import { pool } from "./util";

// 00:04:30 rather than 00:05:00 so the every-5-minutes tick that lands on
// 00:05 still qualifies even if it fires a second early.
const DIGEST_DELAY_SECONDS = 4 * 60 + 30;
const MAX_ITEMS = 20; // stay well under Telegram's message/button limits
const CONCURRENCY = 5;

export async function sendDailyDigests(env: Env, now: number): Promise<void> {
  const users = await getDigestUsers(env.DB, now);

  await pool(users, CONCURRENCY, async user => {
    try {
      // One digest per local calendar day. The comparison is made against the
      // instant of the previous send, so changing timezone can't slip a
      // second digest through for the same day.
      if (user.digest_sent_at > 0 && sameLocalDay(user.timezone, user.digest_sent_at, now)) {
        return; // already sent today
      }
      const dayStart = localMidnightEpoch(user.timezone, now);
      if (now < dayStart + DIGEST_DELAY_SECONDS) return; // wait for 00:05

      const dayEnd = nextOccurrence(user.timezone, 0, 0, dayStart); // next local midnight
      const today = user.reminders.filter(r => r.next_due < dayEnd);

      // Claim first: a failed send must not be retried every minute all day,
      // and a concurrent cron run must not send the same digest twice. The
      // claim is a compare-and-set on the value we read, so exactly one of
      // two overlapping runs wins.
      if (!(await claimDigest(env.DB, user.id, user.digest_sent_at, now))) return;
      if (today.length === 0) return;

      await sendMessage(env.TELEGRAM_BOT_TOKEN, user.chat_id, digestText(user.timezone, now, today), {
        reply_markup: digestKeyboard(user.timezone, now, today),
      });
    } catch (e) {
      console.error(`digest: failed for user ${user.id}:`, e);
    }
  });
}

function timeLabel(tz: string, now: number, r: DigestReminder): string {
  if (r.next_due <= now) return "🔴 due now";
  const lt = localTimeAt(tz, r.next_due);
  return `${pad2(lt.hour)}:${pad2(lt.minute)}`;
}

function digestText(tz: string, now: number, reminders: DigestReminder[]): string {
  const shown = reminders.slice(0, MAX_ITEMS);
  // Truncate before escaping: 20 full 200-char titles of HTML metacharacters
  // would expand past Telegram's 4096-char message limit and the send would
  // fail (after the digest was already claimed). Buttons carry the full label.
  const lines = shown.map(r => `• ${timeLabel(tz, now, r)} — ${escapeHtml(truncate(r.title, 32))}`);
  const more = reminders.length > shown.length ? `\n…and ${reminders.length - shown.length} more` : "";
  return (
    `☀️ <b>Today's reminders</b>\n` +
    `<i>${escapeHtml(formatDayLabel(tz, now))}</i>\n\n` +
    `${lines.join("\n")}${more}\n\n` +
    `Tap a reminder below to open it.`
  );
}

function digestKeyboard(tz: string, now: number, reminders: DigestReminder[]): InlineKeyboardMarkup {
  const rows = reminders.slice(0, MAX_ITEMS).map(r => [
    { text: truncate(`${timeLabel(tz, now, r)} · ${r.title}`, 60), callback_data: `item|${r.id}|0` },
  ]);
  rows.push([{ text: "📋 All reminders", callback_data: "list|0" }]);
  return { inline_keyboard: rows };
}
