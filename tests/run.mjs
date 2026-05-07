// Test runner.
//
//   node tests/run.mjs
//
// The unit tests (scheduling math, web UI logic) run anywhere.
// The integration tests need a local dev server; they are skipped with a
// clear message when one is not running:
//
//   npm run db:local && npm run dev        # in another terminal
//   $env:WEBHOOK_SECRET = "..."            # from .dev.vars
//   node tests/run.mjs
import { spawnSync } from "node:child_process";

const unit = ["tests/cycle.test.mjs", "tests/frontend.test.mjs"];
const integration = ["tests/api.test.mjs", "tests/bot.test.mjs"];

let failed = 0;

for (const file of unit) {
  console.log(`\n${"=".repeat(60)}\n  ${file}\n${"=".repeat(60)}`);
  const r = spawnSync(process.execPath, [file], { stdio: "inherit" });
  if (r.status !== 0) failed++;
}

let serverUp = false;
try {
  const res = await fetch("http://localhost:8787/health", { signal: AbortSignal.timeout(3000) });
  serverUp = res.ok;
} catch {
  serverUp = false;
}

if (!serverUp) {
  console.log(`\n${"=".repeat(60)}\n  integration tests skipped: no dev server on :8787`);
  console.log("  start one with `npm run dev` (and `npm run db:local`) to run them");
} else {
  for (const file of integration) {
    console.log(`\n${"=".repeat(60)}\n  ${file}\n${"=".repeat(60)}`);
    const r = spawnSync(process.execPath, [file], { stdio: "inherit" });
    if (r.status !== 0) failed++;
  }
}

console.log(failed === 0 ? "\nAll test suites passed." : `\n${failed} test suite(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
