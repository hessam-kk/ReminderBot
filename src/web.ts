// Browser API: per-user accounts, session auth, and user-scoped reminder CRUD.
// Every reminder operation is verified to belong to the authenticated user.

import type { Env } from "./types";
import * as db from "./db";
import { DEFAULT_TZ, formatNextDue, isValidTimezone, nextCycleOccurrence, nextFromStart, TZ_PRESETS } from "./time";
import { INTERVALS, START_OPTIONS } from "./keyboards";
import { generateCode, isValidCode, normalizeCode } from "./codes";

const { WEB_ID_BASE } = db;
const LINK_CODE_TTL = 10 * 60; // codes expire after 10 minutes
const SESSION_TTL = 30 * 86400; // 30 days
const LOCK_THRESHOLD = 5; // failed logins before locking
const LOCK_SECONDS = 15 * 60; // lock duration
const PBKDF2_ITER = 100_000;
const MAX_LIST_LIMIT = 200;
const MAX_LIST_OFFSET = 10_000;

const COOKIE = "rb_session";

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * Headers returned with every API response. The API carries session-scoped
 * data, so it is never cached, and it is never framed or sniffed.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
  });
}

function err(message: string, status: number): Response {
  return json({ error: message }, status);
}

/** 405 with an `Allow` header, for routes that only answer one verb. */
function methodNotAllowed(allowed: string[]): Response {
  return new Response(JSON.stringify({ error: "Method not allowed." }), {
    status: 405,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Allow: allowed.join(", "),
      ...SECURITY_HEADERS,
    },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Length-independent, value-constant string comparison. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password: string, salt: Uint8Array, iterations: number = PBKDF2_ITER): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  return b64(new Uint8Array(bits));
}

async function makePasswordHash(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt);
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${hash}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iter = parseInt(parts[1], 10);
  if (!Number.isFinite(iter) || iter < 1000 || iter > 1_000_000) return false;
  try {
    const salt = fromB64(parts[2]);
    // Honor the iteration count stored in the hash — verifying with a
    // hard-coded count would brick every login after a future bump.
    const hash = await hashPassword(password, salt, iter);
    return timingSafeEqual(hash, parts[3]);
  } catch {
    return false;
  }
}

/**
 * A throw-away hash used when the username does not exist.
 *
 * Verifying a password only for real accounts made the response time depend
 * on whether the account exists, which leaked registered usernames.
 */
let dummyHash: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  if (!dummyHash) dummyHash = makePasswordHash("dummy-password-for-constant-time-login");
  return dummyHash;
}

function sessionCookie(token: string, secure: boolean, maxAge: number): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function clearCookie(secure: boolean): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

function cookieToken(request: Request): string | null {
  const header = request.headers.get("Cookie") ?? "";
  const m = header.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? m[1] : null;
}

interface AuthUser {
  id: number; // web_users.id
  username: string;
  timezone: string;
  linked: boolean;
  telegramUserId: number | null;
  telegramUsername: string | null;
}

async function currentUser(request: Request, env: Env): Promise<AuthUser | null> {
  const token = cookieToken(request);
  if (!token) return null;
  const tokenHash = await db.sha256Hex(token);
  const user = await db.getSessionUser(env.DB, tokenHash, Math.floor(Date.now() / 1000));
  if (!user) return null;

  // Linked accounts operate in the Telegram id space, where the bot lives;
  // the timezone is the shared one from the Telegram-side user row.
  const linked = !!user.telegram_user_id;
  let timezone = user.timezone;
  if (linked && user.telegram_user_id) {
    const tuser = await db.getUser(env.DB, user.telegram_user_id);
    timezone = tuser?.timezone ?? DEFAULT_TZ;
  }
  return {
    id: user.id,
    username: user.username,
    timezone,
    linked,
    telegramUserId: user.telegram_user_id,
    telegramUsername: user.telegram_username,
  };
}

// Unlinked web accounts use the reserved id range; linked accounts use their
// Telegram user id directly (the canonical, shared reminder space).
function reminderUserId(user: AuthUser): number {
  return user.linked && user.telegramUserId ? user.telegramUserId : WEB_ID_BASE + user.id;
}

function int(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

/** Read a bounded integer query parameter. */
function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// ── auth endpoints ───────────────────────────────────────────────────────────

/** Client IP as seen by Cloudflare; empty when the header is absent. */
function clientIp(request: Request): string {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf) return cf;
  const fwd = request.headers.get("X-Forwarded-For");
  return fwd ? fwd.split(",")[0].trim() : "";
}

/**
 * Fixed-window rate limit for the public auth endpoints.
 *
 * Cloudflare always sets `CF-Connecting-IP`, so in production the limit is
 * per client. When the header is missing (local development, or a proxy that
 * strips it) every caller shares one bucket — with a more generous ceiling,
 * so a misconfigured deployment doesn't lock out its own users.
 */
async function allowRequest(
  request: Request,
  env: Env,
  scope: string,
  max: number,
  windowSeconds: number
): Promise<boolean> {
  const ip = clientIp(request);
  const key = ip ? `${scope}:ip:${ip}` : `${scope}:unknown`;
  const limit = ip ? max : max * 3;
  const now = Math.floor(Date.now() / 1000);
  return db.hitRateLimit(env.DB, key, windowSeconds, limit, now);
}

async function register(request: Request, env: Env, secure: boolean): Promise<Response> {
  const body = await readJson(request);
  const username = String(body.username ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  if (!/^[a-z0-9_]{3,32}$/.test(username)) {
    return err("Username must be 3–32 characters: letters, digits, underscore.", 400);
  }
  if (password.length < 8) {
    return err("Password must be at least 8 characters.", 400);
  }
  if (password.length > 1024) {
    return err("Password is too long.", 400);
  }
  // Registration attempts are rate limited so the endpoint can't be used to
  // enumerate usernames in bulk.
  if (!(await allowRequest(request, env, "register", 5, 3600))) {
    return err("Too many sign-up attempts. Please try again later.", 429);
  }
  const existing = await db.getWebUserByUsername(env.DB, username);
  if (existing) return err("That username is already taken.", 409);
  const hash = await makePasswordHash(password);
  try {
    await db.createWebUser(env.DB, username, hash);
  } catch (e) {
    // Two concurrent registrations of the same name both passed the check
    // above; the UNIQUE constraint decides, and the loser gets a 409.
    if (e instanceof Error && /unique/i.test(e.message)) {
      return err("That username is already taken.", 409);
    }
    throw e;
  }
  const user = await db.getWebUserByUsername(env.DB, username);
  return issueSession(user!, request, env, secure, { created: true });
}

async function login(request: Request, env: Env, secure: boolean): Promise<Response> {
  const body = await readJson(request);
  const username = String(body.username ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const now = Math.floor(Date.now() / 1000);
  if (!(await allowRequest(request, env, "login", 20, 600))) {
    return err("Too many login attempts. Please try again later.", 429);
  }
  // Cap PBKDF2 input size so a huge password can't be used as a CPU lever.
  if (password.length > 1024) return err("Invalid username or password.", 401);
  const user = await db.getWebUserByUsername(env.DB, username);
  if (user) {
    // An expired lock must not carry its failure count into the next round,
    // otherwise a single wrong password re-locks the account immediately.
    if (user.locked_until !== null && user.locked_until <= now) {
      await db.clearExpiredLock(env.DB, user.id, now);
      user.failed_attempts = 0;
      user.locked_until = null;
    }
    if (user.locked_until !== null && user.locked_until > now) {
      return err("Too many failed attempts. Try again in a few minutes.", 429);
    }
  }

  // Always run the KDF, even for unknown usernames, so the response time
  // doesn't reveal whether the account exists.
  const stored = user?.password_hash ?? (await getDummyHash());
  const passwordOk = await verifyPassword(password, stored);
  if (!user || !passwordOk) {
    if (user) await db.recordLoginFailure(env.DB, user.id, now + LOCK_SECONDS, LOCK_THRESHOLD);
    return err("Invalid username or password.", 401);
  }
  await db.resetLoginFailures(env.DB, user.id);
  return issueSession(user, request, env, secure, { created: false });
}

async function issueSession(
  user: db.WebUserRow,
  request: Request,
  env: Env,
  secure: boolean,
  extra: Record<string, unknown>
): Promise<Response> {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await db.sha256Hex(token);
  const now = Math.floor(Date.now() / 1000);
  await db.createSession(env.DB, tokenHash, user.id, now + SESSION_TTL);
  // A linked account lives in the Telegram id space, where the Telegram row
  // owns the timezone — report the effective one, not the stale web row.
  let timezone = user.timezone;
  if (user.telegram_user_id) {
    const tuser = await db.getUser(env.DB, user.telegram_user_id);
    timezone = tuser?.timezone ?? DEFAULT_TZ;
  }
  const resp = json({
    ok: true,
    username: user.username,
    timezone,
    linked: !!user.telegram_user_id,
    telegramUsername: user.telegram_username,
    ...extra,
  });
  resp.headers.append("Set-Cookie", sessionCookie(token, secure, SESSION_TTL));
  return resp;
}

async function logout(request: Request, env: Env, secure: boolean): Promise<Response> {
  const token = cookieToken(request);
  if (token) {
    const tokenHash = await db.sha256Hex(token);
    await db.deleteSession(env.DB, tokenHash);
  }
  const resp = json({ ok: true });
  resp.headers.append("Set-Cookie", clearCookie(secure));
  return resp;
}

async function startLink(user: AuthUser, env: Env, request: Request): Promise<Response> {
  if (user.linked) return err("This account is already linked to Telegram.", 400);
  if (!(await allowRequest(request, env, "link", 10, 600))) {
    return err("Too many link codes requested. Please try again later.", 429);
  }
  const now = Math.floor(Date.now() / 1000);
  await db.deleteExpiredLinkCodes(env.DB, now);
  const code = generateCode();
  const codeHash = await db.sha256Hex(code);
  await db.createLinkCode(env.DB, codeHash, user.id, null, null, now, now + LINK_CODE_TTL);
  return json({
    ok: true,
    code,
    expiresIn: LINK_CODE_TTL,
    instructions: `Open Telegram, send /link ${code} to the bot, then wait a moment.`,
  });
}

/** Bot-first login: redeem a code issued by the bot's /web command. */
async function loginWithCode(request: Request, env: Env, secure: boolean): Promise<Response> {
  const body = await readJson(request);
  const code = normalizeCode(String(body.code ?? ""));
  if (!isValidCode(code)) return err("Invalid code.", 400);
  if (!(await allowRequest(request, env, "login-code", 30, 600))) {
    return err("Too many attempts. Please try again later.", 429);
  }

  const codeHash = await db.sha256Hex(code);
  const now = Math.floor(Date.now() / 1000);
  const lc = await db.getLinkCode(env.DB, codeHash);
  if (!lc || lc.expires_at <= now) {
    await db.deleteLinkCode(env.DB, codeHash);
    return err("That code is invalid or expired. Send /web to the bot for a fresh one.", 400);
  }
  if (!lc.telegram_user_id) {
    // A web-issued link code pasted here stays valid for linking — its
    // purpose check comes before consumption.
    return err("That code wasn't issued for web login. Get one by sending /web to the bot.", 400);
  }
  // Consume the code atomically: only the caller whose DELETE actually
  // removed the row may proceed, so a code can't be redeemed twice.
  if (!(await db.deleteLinkCode(env.DB, codeHash))) {
    return err("That code has already been used. Send /web to the bot for a fresh one.", 400);
  }

  const tgId = lc.telegram_user_id;
  // The Telegram-side user must exist so the cron sweep can deliver
  // notifications; the user's chat id equals their id in private chats.
  const tuser = await db.getOrCreateUser(env.DB, tgId, tgId);

  let user = await db.getWebUserByTelegram(env.DB, tgId);
  if (!user) {
    try {
      // Auto-create a linked web account owned by this Telegram identity.
      let username = `tg_${tgId}`;
      let n = 1;
      while (await db.getWebUserByUsername(env.DB, username)) {
        n++;
        username = `tg_${tgId}_${n}`;
      }
      const randomPass = toHex(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await makePasswordHash(randomPass); // never used; code login is the entry
      await db.createWebUser(env.DB, username, hash);
      const created = await db.getWebUserByUsername(env.DB, username);
      // Adopt the Telegram timezone so both sides agree from the start.
      await db.setWebUserTimezone(env.DB, created!.id, tuser.timezone, tuser.tz_explicit === 1);
      await db.linkWebUserToTelegram(env.DB, created!.id, tgId, lc.telegram_username ?? null);
      // Re-read: the row fetched above predates the link, so it still reports
      // "not linked" and the pre-link timezone.
      user = (await db.getWebUserById(env.DB, created!.id)) ?? created;
    } catch (e) {
      // A concurrent redemption of a different code for the same Telegram
      // account may have created+linked the account first (UNIQUE on
      // username or telegram_user_id). Adopt that account instead of
      // failing after the code was already consumed.
      const raced = await db.getWebUserByTelegram(env.DB, tgId);
      if (!raced) throw e;
      user = raced;
    }
  }

  return issueSession(user!, request, env, secure, { viaCode: true });
}

// ── authenticated endpoints ──────────────────────────────────────────────────

async function listReminders(user: AuthUser, env: Env, url: URL): Promise<Response> {
  const uid = reminderUserId(user);
  const now = Math.floor(Date.now() / 1000);
  const limit = intParam(url, "limit", MAX_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  const offset = intParam(url, "offset", 0, 0, MAX_LIST_OFFSET);
  const [total, rows] = await Promise.all([
    db.countReminders(env.DB, uid),
    db.listReminders(env.DB, uid, limit, offset),
  ]);
  return json({
    total,
    count: rows.length,
    limit,
    offset,
    now,
    reminders: rows.map(r => ({
      id: r.id,
      title: r.title,
      intervalDays: r.interval_days,
      hour: r.hour,
      minute: r.minute,
      nextDue: r.next_due,
      active: r.active === 1,
      streak: r.streak,
      bestStreak: r.best_streak,
      dueNow: r.next_due <= now,
    })),
  });
}

async function createReminder(user: AuthUser, env: Env, request: Request): Promise<Response> {
  const body = await readJson(request);
  const title = String(body.title ?? "").trim().slice(0, 200);
  const intervalDays = int(body.intervalDays);
  const hour = int(body.hour);
  const minute = int(body.minute);
  const offset = int(body.offsetDays ?? 0);
  if (!title) return err("Title is required.", 400);
  if (intervalDays === null || intervalDays < 1 || intervalDays > 3650) {
    return err("Interval must be between 1 and 3650 days.", 400);
  }
  if (hour === null || hour < 0 || hour > 23 || minute === null || minute < 0 || minute > 59) {
    return err("Time must be a valid HH:MM.", 400);
  }
  if (offset === null || offset < 0 || offset > 5000) {
    return err("Start offset must be between 0 and 5000 days.", 400);
  }
  const now = Math.floor(Date.now() / 1000);
  const nextDue = nextFromStart(user.timezone, hour, minute, now, intervalDays, offset);
  const r = await db.createReminder(env.DB, reminderUserId(user), title, intervalDays, hour, minute, nextDue, now);
  return json({ ok: true, reminder: { id: r.id, nextDue, dueNow: nextDue <= now } }, 201);
}

async function getReminder(user: AuthUser, env: Env, id: number): Promise<Response> {
  const r = await ownReminder(user, env, id);
  if (!r) return err("Reminder not found.", 404);
  const now = Math.floor(Date.now() / 1000);
  return json({
    id: r.id,
    title: r.title,
    intervalDays: r.interval_days,
    hour: r.hour,
    minute: r.minute,
    nextDue: r.next_due,
    active: r.active === 1,
    streak: r.streak,
    bestStreak: r.best_streak,
    nextHuman: formatNextDue(user.timezone, r.next_due, now),
  });
}

async function ownReminder(user: AuthUser, env: Env, id: number): Promise<db.ReminderRow | null> {
  const r = await db.getReminder(env.DB, id);
  if (!r || r.user_id !== reminderUserId(user)) return null;
  return r;
}

async function reminderAction(user: AuthUser, env: Env, id: number, action: string, request: Request): Promise<Response> {
  const r = await ownReminder(user, env, id);
  if (!r) return err("Reminder not found.", 404);
  const now = Math.floor(Date.now() / 1000);

  switch (action) {
    case "done": {
      const updated = await db.markDone(env.DB, id, now, user.timezone);
      return json({
        ok: true,
        duplicate: updated.duplicate,
        streak: updated.streak,
        bestStreak: updated.best_streak,
        nextDue: updated.next_due,
      });
    }
    case "snooze": {
      const body = await readJson(request);
      const seconds = int(body.seconds ?? 3600);
      const s = seconds === 86400 ? 86400 : 3600;
      // Same rule as the bot: from a fired notification snooze is from now;
      // before firing it's relative to the upcoming due date, so "+1d"
      // can't pull a far-future reminder to tomorrow.
      const until = db.snoozedDue(r, now, s);
      await db.snooze(env.DB, id, until);
      return json({ ok: true, nextDue: until });
    }
    case "pause": {
      const active = await db.toggleActive(env.DB, id);
      return json({ ok: true, active: active === 1 });
    }
    case "interval": {
      const body = await readJson(request);
      const days = int(body.days);
      if (days === null || days < 1 || days > 3650) return err("Interval must be between 1 and 3650 days.", 400);
      // Keep the cycle anchored on the reminder's own due date, exactly like
      // the bot's interval editor does (on the notified cycle when the cron
      // has already advanced next_due past it).
      const anchorDue = r.pending_cycle_due ?? r.next_due;
      const nextDue = nextCycleOccurrence(user.timezone, r.hour, r.minute, anchorDue, days, now);
      await db.updateInterval(env.DB, id, days, nextDue);
      return json({ ok: true, intervalDays: days, nextDue });
    }
    default:
      return err("Not found.", 404);
  }
}

// ── stats / timezone ─────────────────────────────────────────────────────────

async function statsApi(user: AuthUser, env: Env): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const s = await db.stats(env.DB, reminderUserId(user), now);
  return json({
    totalCount: s.totalCount,
    activeCount: s.activeCount,
    totalDone: s.totalDone,
    bestStreak: s.bestStreak,
    topStreaks: s.topStreaks,
    upcoming: s.upcoming.map(u => ({ ...u, nextHuman: formatNextDue(user.timezone, u.next_due, now) })),
  });
}

// ── router ───────────────────────────────────────────────────────────────────

/** Every route the API serves. Anything else is a plain 404. */
const API_ROUTES = new Set([
  "meta",
  "register",
  "login",
  "login-code",
  "logout",
  "me",
  "link",
  "stats",
  "reminders",
  "timezone",
]);

export async function handleApi(request: Request, env: Env): Promise<Response> {
  try {
    return await handleApiInner(request, env);
  } catch (e) {
    // A DB/constraint error must surface as a JSON 500, not a bare worker
    // exception page.
    console.error("api: unhandled error:", e);
    return err("Internal error.", 500);
  }
}

async function handleApiInner(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  if (parts.length < 2 || parts[0] !== "api") return err("Not found.", 404);
  const method = request.method;
  const secure = url.protocol === "https:";
  const route = parts[1];

  // An unknown route is a 404 whether or not the caller is signed in —
  // reporting it as "not authenticated" would leak which paths exist.
  if (!API_ROUTES.has(route)) return err("Not found.", 404);

  // ── public routes ──
  if (parts.length === 2) {
    if (route === "meta") {
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return json({
        intervals: INTERVALS,
        tzPresets: TZ_PRESETS,
        startOptions: START_OPTIONS,
        defaultTz: DEFAULT_TZ,
      });
    }
    if (route === "register") {
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return register(request, env, secure);
    }
    if (route === "login") {
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return login(request, env, secure);
    }
    if (route === "login-code") {
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return loginWithCode(request, env, secure);
    }
    if (route === "logout") {
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return logout(request, env, secure);
    }
  }

  const user = await currentUser(request, env);
  if (!user) return err("Not authenticated.", 401);

  // ── authenticated routes ──
  if (parts.length === 2) {
    if (route === "me") {
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return json({
        username: user.username,
        timezone: user.timezone,
        linked: user.linked,
        telegramUsername: user.telegramUsername,
      });
    }
    if (route === "link") {
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return startLink(user, env, request);
    }
    if (route === "stats") {
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return statsApi(user, env);
    }
    if (route === "reminders") {
      if (method === "GET") return listReminders(user, env, url);
      if (method === "POST") return createReminder(user, env, request);
      return methodNotAllowed(["GET", "POST"]);
    }
    if (route === "timezone") {
      if (method === "GET") return json({ timezone: user.timezone });
      if (method === "POST") {
        const body = await readJson(request);
        const tz = String(body.timezone ?? "").trim();
        if (!isValidTimezone(tz)) return err("Not a valid IANA timezone.", 400);
        if (user.linked && user.telegramUserId) {
          // Linked accounts share the Telegram-side timezone.
          await db.setTimezone(env.DB, user.telegramUserId, tz);
        } else {
          await db.setWebUserTimezone(env.DB, user.id, tz);
        }
        return json({ ok: true, timezone: tz });
      }
      return methodNotAllowed(["GET", "POST"]);
    }
  }

  if (parts.length >= 3 && route === "reminders") {
    const id = Number(parts[2]);
    if (!Number.isInteger(id) || id <= 0) return err("Not found.", 404);
    if (parts.length === 3) {
      if (method === "GET") return getReminder(user, env, id);
      if (method === "DELETE") {
        const r = await ownReminder(user, env, id);
        if (!r) return err("Reminder not found.", 404);
        await db.deleteReminder(env.DB, id);
        return json({ ok: true });
      }
      return methodNotAllowed(["GET", "DELETE"]);
    }
    if (parts.length === 4) {
      // Every action changes state, so it has to be a POST. Accepting GET
      // here would let a link or a redirect complete, snooze or pause a
      // reminder: the session cookie is SameSite=Lax, which *is* sent on
      // cross-site top-level navigations.
      if (method !== "POST") return methodNotAllowed(["POST"]);
      return reminderAction(user, env, id, parts[3], request);
    }
  }

  return err("Not found.", 404);
}
