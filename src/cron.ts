// Cron sweep: deliver the daily digest and due reminders, then schedule the
// next occurrence. Invoked by the worker's scheduled handler every 5 minutes.

import type { Env } from "./types";
import {
  advanceNextDue,
  clearStaleStates,
  deactivate,
  deleteExpiredLinkCodes,
  deleteExpiredSessions,
  getDueReminders,
  getUser,
  pruneRateLimits,
  pruneUpdateLog,
} from "./db";
import { escapeHtml, sendMessage } from "./telegram";
import { nextCycleOccurrence } from "./time";
import { dueKeyboard, intervalLabel } from "./keyboards";
import { sendDailyDigests } from "./digest";
import { pool } from "./util";
import { STATE_TTL_SECONDS } from "./config";

/** How many reminders to deliver at the same time. */
const CONCURRENCY = 5;

export async function runCron(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  await housekeeping(env, now);

  // A digest failure (e.g. a missing column) must never block due reminders.
  try {
    await sendDailyDigests(env, now);
  } catch (e) {
    console.error("cron: daily digest sweep failed:", e);
  }

  const due = await getDueReminders(env.DB, now);
  if (due.length === 0) return;

  // Deliver in parallel: every step is a Telegram API round-trip, and doing
  // them one after another could outlive the worker's execution budget.
  await pool(due, CONCURRENCY, async r => {
    const user = await getUser(env.DB, r.user_id);
    if (!user) return;

    const text =
      `🔔 <b>${escapeHtml(r.title)}</b>\n` +
      `⏱ ${intervalLabel(r.interval_days)}\n\n` +
      `Tap ✅ when done, or ⏰ to snooze.`;

    try {
      await sendMessage(env.TELEGRAM_BOT_TOKEN, user.chat_id, text, {
        reply_markup: dueKeyboard(r),
      });
      // Schedule the next cycle immediately so we never spam the same
      // reminder; Done/Snooze may still reschedule from here. The cycle is
      // measured in local calendar days, not 24h blocks, so fractional
      // offsets and DST can't shift it onto the wrong day — and it is
      // anchored on the reminder's own due date, so a late delivery doesn't
      // drag the whole recurring schedule out of phase.
      await advanceNextDue(
        env.DB,
        r.id,
        nextCycleOccurrence(user.timezone, r.hour, r.minute, r.next_due, r.interval_days, now)
      );
    } catch (e) {
      console.error(`cron: failed to deliver reminder ${r.id}:`, e);
      // Bot blocked/chat closed → stop retrying forever
      if (e instanceof Error && /forbidden|blocked by the user|bot was kicked/i.test(e.message)) {
        await deactivate(env.DB, r.id);
      }
    }
  });
}

/** Drop expired rows so the tables don't grow without bound. */
async function housekeeping(env: Env, now: number): Promise<void> {
  const dayAgo = now - 86400;
  const weekAgo = now - 7 * 86400;
  try {
    await deleteExpiredSessions(env.DB, now);
    await deleteExpiredLinkCodes(env.DB, now);
    await clearStaleStates(env.DB, now - STATE_TTL_SECONDS);
    await pruneRateLimits(env.DB, weekAgo);
    await pruneUpdateLog(env.DB, dayAgo);
  } catch (e) {
    console.error("cron: housekeeping failed:", e);
  }
}
