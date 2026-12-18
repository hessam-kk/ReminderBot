// Cron sweep: deliver the daily digest and due reminders, then schedule the
// next occurrence. Invoked by the worker's scheduled handler every 5 minutes.

import type { Env } from "./types";
import {
  claimDueReminder,
  clearStaleStates,
  deactivate,
  deleteExpiredLinkCodes,
  deleteExpiredSessions,
  getDueReminders,
  pruneRateLimits,
  pruneUpdateLog,
  releaseDueClaim,
} from "./db";
import { escapeHtml, sendMessage } from "./telegram";
import { DEFAULT_TZ, isValidTimezone, nextCycleOccurrence } from "./time";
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
    // A stored timezone Intl can't handle would otherwise throw here every
    // tick and loop forever; fall back to the default for scheduling.
    const tz = isValidTimezone(r.user_timezone) ? r.user_timezone : DEFAULT_TZ;

    const text =
      `🔔 <b>${escapeHtml(r.title)}</b>\n` +
      `⏱ ${intervalLabel(r.interval_days)}\n\n` +
      `Tap ✅ when done, or ⏰ to snooze.`;

    // Claim before sending: atomically roll this reminder to its next cycle
    // and record the notified cycle in pending_cycle_due (markDone anchors
    // on it, so Done doesn't skip an occurrence). The CAS on next_due means
    // an overlapping tick — or a user action in between — wins, and this
    // tick silently skips instead of double-sending. The cycle is measured
    // in local calendar days and anchored on the reminder's own due date,
    // so a late delivery doesn't drag the schedule out of phase.
    const nextDue = nextCycleOccurrence(tz, r.hour, r.minute, r.next_due, r.interval_days, now);
    const claimed = await claimDueReminder(env.DB, r.id, r.next_due, nextDue, r.next_due);
    if (!claimed) return;

    try {
      await sendMessage(env.TELEGRAM_BOT_TOKEN, r.chat_id, text, {
        reply_markup: dueKeyboard(r),
      });
    } catch (e) {
      console.error(`cron: failed to deliver reminder ${r.id}:`, e);
      // Bot blocked/chat gone → stop retrying forever. Anything else is
      // treated as transient: hand the claim back (only if the row is
      // still exactly as we left it) so the next tick tries again.
      if (
        e instanceof Error &&
        /forbidden|blocked by the user|bot was kicked|chat not found|user deactivated|bot can't initiate/i.test(
          e.message
        )
      ) {
        await deactivate(env.DB, r.id);
      } else {
        await releaseDueClaim(env.DB, r.id, nextDue, r.next_due, r.next_due).catch(releaseErr =>
          console.error(`cron: failed to release claim for reminder ${r.id}:`, releaseErr)
        );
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
