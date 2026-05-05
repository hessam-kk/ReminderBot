// Non-secret configuration shared between the bot and the web API.

/** Public URL of the web app. Kept in one place so the bot never drifts. */
export const WEB_APP_URL = "https://reminder-bot.hessam2.workers.dev";

/** How long a multi-step bot conversation stays alive without progress. */
export const STATE_TTL_SECONDS = 24 * 3600;

/** Minimum gap between two `/web` login codes for the same user. */
export const WEB_CODE_COOLDOWN_SECONDS = 60;
