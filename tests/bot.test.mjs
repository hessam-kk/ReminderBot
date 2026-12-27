// Bot-flow integration test against a running dev server.
// Covers the audit findings that live in the Telegram flow.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const base = process.env.BASE_URL || "http://localhost:8787";
const secret = process.env.WEBHOOK_SECRET ?? readDevVars();
if (!secret) throw new Error("WEBHOOK_SECRET is not set and .dev.vars has no TELEGRAM_WEBHOOK_SECRET");

/** Fall back to the local .dev.vars so the test runs without extra setup. */
function readDevVars() {
  try {
    const line = fs
      .readFileSync(".dev.vars", "utf8")
      .split("\n")
      .find((l) => l.startsWith("TELEGRAM_WEBHOOK_SECRET="));
    return line ? line.split("=").slice(1).join("=").trim() : null;
  } catch {
    return null;
  }
}

let all = true;
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  all = all && pass;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
  if (!pass) console.log(`        got ${JSON.stringify(actual)}  want ${JSON.stringify(expected)}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Random update ids: the worker de-duplicates update_id, so a fixed range
// would make the test pass only the first time it runs.
let updateId = 900000 + Math.floor(Math.random() * 900000);

/** wrangler dev can drop a localhost connection while the fixtures run
 * against the same SQLite file; retry network errors so one dropped
 * connection doesn't fail the whole suite. */
async function fetchRetry(url, init) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      lastErr = e;
      await sleep(300 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function webhook(body) {
  const res = await fetchRetry(`${base}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify({ update_id: updateId++, ...body }),
  });
  return { status: res.status, body: await res.text() };
}

// A Telegram-side chat id that does not exist: the bot's messages fail with
// "chat not found", which is harmless and lets us assert on DB state.
const CHAT = 515151;

function sql(file) {
  // Spawn wrangler through node directly: spawnSync cannot launch .cmd
  // shims on Windows without a shell.
  const out = execFileSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "d1",
      "execute",
      "reminder-bot-db",
      "--local",
      "--file",
      `tests/sql/${file}`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return out;
}
const count = (out, label) => {
  const m = out.match(new RegExp(`"${label}"\\s*:\\s*(\\d+)`));
  return m ? Number(m[1]) : null;
};

/** First row of a fixture's result set, parsed from wrangler's JSON output. */
function sqlRow(file) {
  const out = sql(file);
  const arr = JSON.parse(out.slice(out.indexOf("[")));
  return arr[0]?.results?.[0] ?? null;
}

/** Convenience wrappers for the fixtures that read the flow's live state. */
const flowState = () => sqlRow("state-name.sql");
const lastReminder = () => sqlRow("last-reminder.sql");
const doneReminder = () => sqlRow("done-reminder.sql");
const stateName = () => flowState()?.state ?? null;
const stateData = () => {
  try {
    return JSON.parse(flowState()?.data ?? "{}");
  } catch {
    return {};
  }
};
/** A callback button press, the way Telegram delivers one. */
const press = (cbId, data, messageId = 30) =>
  webhook({
    callback_query: {
      id: cbId,
      from: { id: CHAT, username: "tester" },
      message: { chat: { id: CHAT }, message_id: messageId },
      data,
    },
  });

/** The webhook answers before handleUpdate finishes (the work runs in
 * waitUntil), so poll the DB for the press to land instead of guessing a
 * delay. Returns the last read, matched or not, for the final check. */
async function until(read, matches, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  for (;;) {
    value = read();
    if (matches(value)) return value;
    if (Date.now() > deadline) return value;
    await sleep(400);
  }
}

console.log("--- FINDING #18: the webhook refuses an update without the secret ---\n");
{
  const res = await fetchRetry(`${base}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: 1, message: { chat: { id: 1 }, from: { id: 1 }, text: "/start" } }),
  });
  check("no secret -> 401", res.status, 401);
}

console.log("\n--- FINDING #19: a channel post (no `from` user) is ignored ---\n");
{
  sql("cleanup.sql");
  const res = await webhook({
    message: { message_id: 1, chat: { id: -100123456 }, sender_chat: { id: -100123456 }, text: "/add" },
  });
  await sleep(400);
  const out = sql("count-reminders.sql");
  check("the update was accepted", res.status, 200);
  check("no state row was created for the channel", count(out, "states"), 0);
  check("no reminder row was created for the channel", count(out, "reminders"), 0);
}

console.log("\n--- FINDING #20/#21: an empty title is answered, and a stale flow is dropped ---\n");
{
  sql("cleanup.sql");
  await webhook({ message: { message_id: 2, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
  await sleep(400);
  check("the add flow is waiting for a title", count(sql("state.sql"), "c"), 1);

  await webhook({ message: { message_id: 3, chat: { id: CHAT }, from: { id: CHAT }, text: "   " } });
  await sleep(400);
  check("an empty title keeps the flow open (and asks again)", count(sql("state.sql"), "c"), 1);

  // Age the state past its TTL: the stale flow must be dropped instead of
  // swallowing the next message.
  sql("age-state.sql");
  await webhook({ message: { message_id: 4, chat: { id: CHAT }, from: { id: CHAT }, text: "hello there" } });
  await sleep(400);
  check("the stale state was dropped", count(sql("state.sql"), "c"), 0);
}

console.log("\n--- FINDING #29: /web is throttled ---\n");
{
  sql("cleanup.sql");
  const first = await webhook({ message: { message_id: 5, chat: { id: CHAT }, from: { id: CHAT }, text: "/web" } });
  await sleep(400);
  const second = await webhook({ message: { message_id: 6, chat: { id: CHAT }, from: { id: CHAT }, text: "/web" } });
  await sleep(400);
  check("the first /web was accepted", first.status, 200);
  check("the second /web was accepted (and throttled in the bot)", second.status, 200);
  check("only one code was minted", count(sql("count-codes.sql"), "c"), 1);
}

console.log("\n--- FINDING #4: the delete confirmation checks that the reminder is yours ---\n");
{
  sql("cleanup.sql");
  sql("seed-foreign-reminder.sql");
  const res = await webhook({
    callback_query: {
      id: "1",
      from: { id: CHAT },
      message: { chat: { id: CHAT }, message_id: 1 },
      data: "delc|y|999999|0",
    },
  });
  await sleep(500);
  check("the callback was accepted", res.status, 200);
  check("the other user's reminder still exists", count(sql("count-foreign-reminder.sql"), "c"), 1);
  sql("cleanup-foreign.sql");
}

// ── the inline-button flows end to end ───────────────────────────────────────
// Each press is delivered exactly the way Telegram sends it (an update with
// a callback_query), and the effect is asserted on the D1 state the flow
// leaves behind. This is the coverage that would have caught the buttons
// going dead.

console.log("\n--- BUTTONS: adding a reminder entirely through the buttons ---\n");
{
  sql("cleanup.sql");
  await webhook({ message: { message_id: 10, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
  check("the add flow is waiting for a title", (await until(stateName, (s) => s === "title")), "title");

  await webhook({ message: { message_id: 11, chat: { id: CHAT }, from: { id: CHAT }, text: "Tea break" } });
  await until(stateName, (s) => s === "interval");
  const interval = stateData();
  check("the interval keyboard's step is 'interval'", stateName(), "interval");
  check("the title was carried into the flow", interval.title, "Tea break");

  await press("b1", "add_iv|7");
  await until(stateName, (s) => s === "start");
  const start = stateData();
  check("pressing 'Every week' moves to the start step", stateName(), "start");
  check("the interval was recorded", start.days, 7);

  await press("b2", "st|0");
  await until(stateName, (s) => s === "time");
  const time = stateData();
  check("pressing 'Today' moves to the time step", stateName(), "time");
  check("the start offset was recorded", time.offset, 0);

  await press("b3", "add_time|09:00");
  // finishAdd creates the reminder and then clears the flow's state.
  await until(stateName, (s) => s === null);
  check("the flow is finished (state cleared)", stateName(), null);
  const r = lastReminder();
  check("the reminder was created", r?.title, "Tea break");
  check("it repeats every 7 days", r?.interval_days, 7);
  check("it fires at 09:00", [r?.hour, r?.minute], [9, 0]);
  check("it is active", r?.active, 1);
}

console.log("\n--- BUTTONS: done, snooze, pause, edit interval and delete ---\n");
{
  const r0 = lastReminder();
  const id = r0?.id;
  const now = Math.floor(Date.now() / 1000);

  await press("b4", `done|${id}`);
  await until(lastReminder, (r) => r?.streak === 1);
  const done = lastReminder();
  check("✅ Done counted the completion", done?.streak, 1);
  check("✅ Done advanced the cycle", done?.next_due > r0.next_due, true);
  await until(() => count(sql("count-history.sql"), "c"), (c) => c === 1);
  check("✅ Done wrote history", count(sql("count-history.sql"), "c"), 1);

  await press("b5", `done|${id}`);
  await sleep(1200); // a no-op press leaves no DB trace; give it time to land
  check("a second ✅ Done does not double-count", lastReminder()?.streak, 1);

  // This reminder hasn't fired (no cron notification outstanding), so a
  // snooze defers its upcoming occurrence by an hour — it must not drag a
  // reminder due days away to tomorrow. (Snoozing the *fired* notification
  // is relative to now; that path carries pending_cycle_due.)
  const preSnoozeDue = lastReminder()?.next_due;
  await press("b6", `snooze|${id}|3600`);
  const snoozed = await until(
    lastReminder,
    (r) => r?.next_due > preSnoozeDue + 3500 && r?.next_due < preSnoozeDue + 3700
  );
  check(
    "⏰ +1h defers the upcoming occurrence by an hour",
    snoozed?.next_due > preSnoozeDue + 3500 && snoozed?.next_due < preSnoozeDue + 3700,
    true
  );

  await press("b7", `pause|${id}|0`);
  check("⏸ Pause deactivated the reminder", (await until(lastReminder, (r) => r?.active === 0))?.active, 0);
  await press("b8", `pause|${id}|0`);
  check("⏸ Pause again resumed it", (await until(lastReminder, (r) => r?.active === 1))?.active, 1);

  await press("b9", `edit_iv|${id}|14`);
  const edited = await until(lastReminder, (r) => r?.interval_days === 14);
  check("✏️ Interval editor changed the interval", edited?.interval_days, 14);
  check("✏️ The edited cycle stays in the future", edited?.next_due > now, true);

  await press("b10", `delc|y|${id}|0`);
  await until(lastReminder, (r) => r === null);
  check("🗑 Delete removed the reminder", lastReminder()?.title ?? null, null);
  await until(() => count(sql("count-history.sql"), "c"), (c) => c === 0);
  check("🗑 Delete removed its history", count(sql("count-history.sql"), "c"), 0);

  // The delete of an unknown id answers "not found" and must not throw.
  check("🗑 Deleting an unknown id is accepted", (await press("b11", "delc|y|999999|0")).status, 200);
}

console.log("\n--- DEDUP: the same update_id only acts once ---\n");
{
  sql("cleanup.sql");
  await webhook({ message: { message_id: 12, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
  await until(stateName, (s) => s === "title");
  await webhook({ message: { message_id: 13, chat: { id: CHAT }, from: { id: CHAT }, text: "Tea break" } });
  check("the flow is on the interval step", (await until(stateName, (s) => s === "interval")), "interval");

  // Walk to the start step with the proper button first: the st| buttons
  // only act while the flow is actually on that step.
  await press("d0", "add_iv|7");
  await until(stateName, (s) => s === "start");

  const redelivered = 424242;
  await webhook({
    update_id: redelivered,
    callback_query: { id: "d1", from: { id: CHAT }, message: { chat: { id: CHAT }, message_id: 40 }, data: "st|3" },
  });
  check("the first delivery set the offset", (await until(stateData, (d) => d.offset === 3)).offset, 3);

  await webhook({
    update_id: redelivered,
    callback_query: { id: "d2", from: { id: CHAT }, message: { chat: { id: CHAT }, message_id: 41 }, data: "st|5" },
  });
  await sleep(1200); // a rejected delivery leaves no DB trace; give it time to land
  check("a redelivered update_id was ignored (offset unchanged)", stateData().offset, 3);
}

console.log("\n--- SCHEMA DRIFT: Done still works before migration 0009 is applied ---\n");
{
  // Regression: deploying new code without `db:remote` left the production
  // reminders table without pending_cycle_due, so every Done tap failed
  // with "no such column" and the button answered "Something went wrong".
  // Done must degrade to the pre-0009 update instead of failing.
  sql("cleanup.sql");
  sql("drop-pending-column.sql");
  try {
    sql("seed-done-reminder.sql");
    await press("drift1", "done|777777");
    const drifted = await until(doneReminder, (r) => r?.streak === 1);
    check("Done counted without the pending_cycle_due column", drifted?.streak, 1);
    check("Done still advanced the cycle without the column", drifted?.next_due > 1700000000, true);
    check("a repeat Done is still a duplicate without the column", (await press("drift2", "done|777777")).status, 200);
    await sleep(1200);
    check("the repeat Done did not double-count without the column", doneReminder()?.streak, 1);
  } finally {
    sql("add-pending-column.sql");
  }

  // After the column is restored the full pending-cycle path works again.
  sql("seed-done-reminder.sql");
  await press("drift3", "done|777777");
  const restored = await until(doneReminder, (r) => r?.streak === 1);
  check("Done counted after the column was restored", restored?.streak, 1);
  // (wrangler's JSON renders SQL NULL as the string "null".)
  check("pending_cycle_due is null after a normal Done", String(restored?.pending_cycle_due), "null");
  sql("cleanup.sql");
}

console.log("\n--- FAIL-OPEN: a missing update_log table must not swallow updates ---\n");
{
  // A deploy that ships new code without `npm run db:remote` leaves the
  // worker querying a table that does not exist. The claim is an
  // optimisation, so the update must still be processed.
  sql("cleanup.sql");
  sql("drop-update-log.sql");
  try {
    await webhook({ message: { message_id: 14, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
    check("the add flow started without the dedup table", (await until(stateName, (s) => s === "title")), "title");

    await webhook({ message: { message_id: 15, chat: { id: CHAT }, from: { id: CHAT }, text: "Tea break" } });
    check("the title step still worked without the dedup table", (await until(stateName, (s) => s === "interval")), "interval");

    // Proper button sequence: interval (add_iv) then start (st) — each
    // step's buttons only act while the flow is on that step.
    await press("f1a", "add_iv|7");
    await until(stateName, (s) => s === "start");
    await press("f1", "st|7");
    check("the button still worked without the dedup table", (await until(stateData, (d) => d.offset === 7)).offset, 7);
  } finally {
    sql("recreate-update-log.sql");
  }

  // Restart the flow so the start-step buttons are live again.
  await webhook({ message: { message_id: 16, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
  await until(stateName, (s) => s === "title");
  await webhook({ message: { message_id: 17, chat: { id: CHAT }, from: { id: CHAT }, text: "Tea break" } });
  await until(stateName, (s) => s === "interval");
  await press("f2a", "add_iv|7");
  await until(stateName, (s) => s === "start");
  await press("f2", "st|9", 42);
  check("the offset advanced after the table was restored", (await until(stateData, (d) => d.offset === 9)).offset, 9);

  // Same update_id delivered twice with *different* payloads: only the first
  // may act, so a second press sneaking through means dedup is still broken.
  await webhook({ message: { message_id: 18, chat: { id: CHAT }, from: { id: CHAT }, text: "/add" } });
  await until(stateName, (s) => s === "title");
  await webhook({ message: { message_id: 19, chat: { id: CHAT }, from: { id: CHAT }, text: "Tea break" } });
  await until(stateName, (s) => s === "interval");
  await press("f3a", "add_iv|7");
  await until(stateName, (s) => s === "start");
  const redelivered = 424243;
  await webhook({
    update_id: redelivered,
    callback_query: { id: "f3", from: { id: CHAT }, message: { chat: { id: CHAT }, message_id: 43 }, data: "st|11" },
  });
  check("the offset advanced again after the table was restored", (await until(stateData, (d) => d.offset === 11)).offset, 11);

  await webhook({
    update_id: redelivered,
    callback_query: { id: "f4", from: { id: CHAT }, message: { chat: { id: CHAT }, message_id: 44 }, data: "st|13" },
  });
  await sleep(1200); // a rejected delivery leaves no DB trace; give it time to land
  check("de-duplication is back in force", stateData().offset, 11);
}

console.log(`\n${all ? "ALL PASS" : "SOME FAILED"}`);
process.exit(all ? 0 : 1);
