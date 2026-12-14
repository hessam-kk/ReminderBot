// Web API integration test against a running dev server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const base = process.env.BASE_URL || "http://localhost:8787";
let all = true;
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  all = all && pass;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
  if (!pass) console.log(`        got ${JSON.stringify(actual)}  want ${JSON.stringify(expected)}`);
};

function sql(file) {
  return execFileSync(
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
}

let cookie = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function api(method, path, body) {
  const res = await fetchRetry(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, data, headers: res.headers };
}

const suffix = Math.random().toString(36).slice(2, 8);
const user = `it${suffix}`;
const password = "supersecret123";

console.log("--- register + session ---\n");
{
  sql("clear-limits.sql");
  const r = await api("POST", "/api/register", { username: user, password });
  check("register -> 200", r.status, 200);
  check("a session cookie was set", cookie.startsWith("rb_session="), true);
  const me = await api("GET", "/api/me");
  check("me -> the right user", me.data.username, user);
}

console.log("\n--- FINDING #12: an unknown route is a 404, not a 401 ---\n");
{
  const r = await api("GET", "/api/nope");
  check("unknown path -> 404", r.status, 404);
  const anon = await fetchRetry(`${base}/api/nope`);
  check("unknown path (anonymous) -> 404", anon.status, 404);
}

console.log("\n--- FINDING #1: state-changing actions require POST ---\n");
{
  const created = await api("POST", "/api/reminders", {
    title: "Integration reminder",
    intervalDays: 14,
    hour: 9,
    minute: 0,
    offsetDays: 7,
  });
  check("create -> 201", created.status, 201);
  const id = created.data.reminder.id;
  const due = created.data.reminder.nextDue;

  for (const action of ["done", "snooze", "pause"]) {
    const r = await api("GET", `/api/reminders/${id}/${action}`);
    check(`GET /${action} -> 405`, r.status, 405);
    check(`GET /${action} -> Allow: POST`, r.headers.get("allow"), "POST");
  }
  const r = await api("GET", `/api/reminders/${id}`);
  check("GET /api/reminders/:id still works", r.status, 200);

  console.log("\n--- FINDING #11: a repeated completion is ignored ---\n");
  const first = await api("POST", `/api/reminders/${id}/done`, {});
  check("first done -> streak 1", first.data.streak, 1);
  check("first done -> not a duplicate", first.data.duplicate, false);
  const second = await api("POST", `/api/reminders/${id}/done`, {});
  check("second done -> flagged as duplicate", second.data.duplicate, true);
  check("second done -> streak unchanged", second.data.streak, 1);

  console.log("\n--- FINDING #5: the cycle keeps its phase (next due = due + interval) ---\n");
  check("next due is the old due date + 14 days", first.data.nextDue, due + 14 * 86400);

  console.log("\n--- server-side validation of the interval ---\n");
  const bad = await api("POST", "/api/reminders", { title: "x", intervalDays: 0, hour: 9, minute: 0 });
  check("intervalDays 0 -> 400", bad.status, 400);
}

console.log("\n--- FINDING #13: the list is paginated and reports its own total ---\n");
{
  const r = await api("GET", "/api/reminders?limit=1&offset=0");
  check("limit is honoured", r.data.limit, 1);
  check("the page holds one reminder", r.data.reminders.length, 1);
  check("the total counts everything", r.data.total >= 1, true);
  const clamped = await api("GET", "/api/reminders?limit=99999&offset=-5");
  check("the limit is clamped", clamped.data.limit, 200);
  check("the offset is clamped", clamped.data.offset, 0);
}

console.log("\n--- FINDING #10: one-time codes are 80 bits of Crockford base32 ---\n");
{
  const r = await api("POST", "/api/link", {});
  const code = r.data.code;
  check("the code is 16 characters", code.length, 16);
  check("the code uses the Crockford alphabet", /^[0-9A-HJKMNP-TV-Z]{16}$/.test(code), true);

  console.log("\n--- FINDING #7: a bot-issued code can only be redeemed once ---\n");
  const botCode = "ZZZZ111122223333";
  const hash = createHash("sha256").update(botCode).digest("hex");
  const now = Math.floor(Date.now() / 1000);
  const tmp = "tests/sql/tmp-insert-code.sql";
  const fs = await import("node:fs");
  fs.writeFileSync(
    tmp,
    `INSERT OR REPLACE INTO link_codes (code_hash, web_user_id, telegram_user_id, telegram_username, created_at, expires_at) VALUES ('${hash}', NULL, 707070, 'botuser', ${now}, ${now + 600});\n`
  );
  sql(tmp.split("/").pop());
  fs.unlinkSync(tmp);

  const first = await api("POST", "/api/login-code", { code: botCode });
  check("first redemption -> 200", first.status, 200);
  check("the session is linked to Telegram", first.data.linked, true);
  const second = await api("POST", "/api/login-code", { code: botCode });
  check("second redemption -> 400", second.status, 400);

  console.log("\n--- the code is normalised before it is hashed ---\n");
  const botCode2 = "YYYY222233334444";
  const hash2 = createHash("sha256").update(botCode2).digest("hex");
  fs.writeFileSync(
    tmp,
    `INSERT OR REPLACE INTO link_codes (code_hash, web_user_id, telegram_user_id, telegram_username, created_at, expires_at) VALUES ('${hash2}', NULL, 707071, 'botuser2', ${now}, ${now + 600});\n`
  );
  sql(tmp.split("/").pop());
  fs.unlinkSync(tmp);
  const noisy = await api("POST", "/api/login-code", { code: "yyyy-2222-3333-4444" });
  check("lower case + dashes -> 200", noisy.status, 200);
}

console.log("\n--- FINDING #26: the API responses carry hardening headers ---\n");
{
  const r = await api("GET", "/api/meta");
  check("Cache-Control: no-store", r.headers.get("cache-control"), "no-store");
  check("X-Content-Type-Options", r.headers.get("x-content-type-options"), "nosniff");
  check("X-Frame-Options", r.headers.get("x-frame-options"), "DENY");
  check("Referrer-Policy", r.headers.get("referrer-policy"), "no-referrer");
}

console.log(`\n${all ? "ALL PASS" : "SOME FAILED"}`);
process.exit(all ? 0 : 1);
