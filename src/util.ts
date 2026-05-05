// Small helpers shared by the cron sweeps.

/**
 * Run `fn` over `items` with at most `limit` in flight.
 *
 * The cron used to process every due reminder and every digest user one at a
 * time; each step is a Telegram API round-trip, so a long enough queue could
 * outlive the worker's execution budget and be killed half-way through.
 *
 * `fn` is expected to handle its own errors (log + continue); anything that
 * escapes is logged here and does not abort the other items.
 */
export async function pool<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  const width = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        await fn(items[index], index);
      } catch (e) {
        console.error("pool: item failed:", e);
      }
    }
  });
  await Promise.all(workers);
}
