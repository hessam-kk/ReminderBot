# Incident: Done button says "Something went wrong" after deploy

## Symptom

Tapping ✅ Done in Telegram answered **"Something went wrong. Please try
again."** and the reminder was **not** marked done (no streak, no history,
`next_due` unchanged). It happened after every edit + deployment cycle.

## Root cause

Code/schema skew: migration `0009_pending_cycle.sql` (adds
`reminders.pending_cycle_due`) was applied to the **local** database but
never to the **remote** one. The deployed worker's `markDone` update
references `pending_cycle_due`, so D1 rejected every Done tap:

```
handleCallback error: Error: D1_ERROR: no such column: pending_cycle_due: SQLITE_ERROR
```

Other buttons kept working because they don't touch that column, which
made the failure look Done-specific. The deploy flow (`wrangler deploy`
alone) never applied migrations, so the skew reappeared on every deploy.

Evidence (before the fix):

- `wrangler d1 migrations list reminder-bot-db --remote` listed
  `0009_pending_cycle.sql` as still to apply.
- `SELECT name FROM pragma_table_info('reminders') WHERE name = 'pending_cycle_due'`
  against `--remote` returned no rows.

## Fix (three layers)

1. **Apply the migration.** `npm run db:remote` adds the column to
   production. Done then works with full pending-cycle anchoring.
2. **Fail-open code.** Every statement touching `pending_cycle_due`
   (`markDone`, `claimDueReminder`, `releaseDueClaim`, `updateInterval`,
   `deactivate` in `src/db.ts`) catches the specific
   `no such column: pending_cycle_due` error and retries the pre-0009
   form. The bot degrades to anchoring on `next_due` instead of failing
   every Done tap while migrations lag. Same philosophy as the existing
   `claimUpdate` fail-open.
3. **Deploy cannot skip migrations.** `npm run deploy` now runs
   `wrangler d1 migrations apply reminder-bot-db --remote` first, then
   `wrangler deploy`.

## Regression test

`tests/bot.test.mjs`, section **"SCHEMA DRIFT: Done still works before
migration 0009 is applied"**: drops `pending_cycle_due`
(`tests/sql/drop-pending-column.sql`), presses Done through the real
webhook, and asserts the streak counts and the cycle advances; then
restores the column (`tests/sql/add-pending-column.sql`) and asserts
Done still works. This section is red without the fallback and green
with it — it reproduces the exact production failure locally.

## Prevention checklist

- Deploy with `npm run deploy` (applies remote migrations first), not a
  bare `wrangler deploy`.
- When a migration is added, run `npm run db:local` **and**
  `npm run db:remote`, then verify with
  `wrangler d1 migrations list reminder-bot-db --remote` (expect no
  pending migrations).
- Run `npm test` against a dev server (`npm run db:local && npm run dev`)
  before deploying; the bot suite covers the schema-drift case above.
