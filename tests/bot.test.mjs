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
async function webhook(body) {
  const res = await fetch(`${base}/webhook`, {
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

console.log("--- FINDING #18: the webhook refuses an update without the secret ---\n");
{
  const res = await fetch(`${base}/webhook`, {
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

console.log(`\n${all ? "ALL PASS" : "SOME FAILED"}`);
process.exit(all ? 0 : 1);
