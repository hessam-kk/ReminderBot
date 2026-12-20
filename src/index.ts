// Cloudflare Worker entry point: webhook + cron scheduled handler.

import type { Env, Update } from "./types";
import { handleUpdate } from "./bot";
import { runCron } from "./cron";
import { handleApi } from "./web";

/** Constant-time string comparison (lengths are not secret here). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const expected = env.TELEGRAM_WEBHOOK_SECRET;
      if (!expected) {
        // Falling back to "accept everything" would leave the bot's update
        // endpoint open to anyone who guesses the URL.
        console.error("webhook: TELEGRAM_WEBHOOK_SECRET is not configured — refusing the update");
        return new Response("Webhook secret not configured", { status: 503 });
      }
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!secret || !timingSafeEqual(secret, expected)) {
        return new Response("Unauthorized", { status: 401 });
      }
      let update: Update;
      try {
        update = (await request.json()) as Update;
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      ctx.waitUntil(handleUpdate(update, env));
      return new Response("ok");
    }

    if (url.pathname === "/health") {
      return new Response("ReminderBot is alive ✅");
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env));
  },
};