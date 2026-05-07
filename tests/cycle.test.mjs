import { nextCycleOccurrence, occurrenceAfterDays, localTimeAt } from "../src/time.ts";

const TZ = "Asia/Tehran";
const day = 86400;
const show = (e) => {
  const l = localTimeAt(TZ, e);
  return `${l.year}-${String(l.month).padStart(2, "0")}-${String(l.day).padStart(2, "0")} ${String(l.hour).padStart(2, "0")}:${String(l.minute).padStart(2, "0")}`;
};
const ok = (label, actual, expected) => {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}\n        got ${actual}  want ${expected}`);
  return pass;
};

const due = Math.floor(Date.UTC(2026, 2, 22, 5, 30, 0) / 1000); // 2026-03-22 09:00 Tehran
const iv = 14;
let all = true;

console.log("--- FINDING #5: the cycle is anchored on the due date, not on 'now' ---\n");

all &= ok(
  "punctual delivery (now == due) -> due + 14d",
  show(nextCycleOccurrence(TZ, 9, 0, due, iv, due)),
  show(due + 14 * day)
);

all &= ok(
  "late delivery (now == due + 3d) -> still due + 14d, NOT now + 14d",
  show(nextCycleOccurrence(TZ, 9, 0, due, iv, due + 3 * day)),
  show(due + 14 * day)
);

all &= ok(
  "early completion (now == due - 2d) -> due + 14d",
  show(nextCycleOccurrence(TZ, 9, 0, due, iv, due - 2 * day)),
  show(due + 14 * day)
);

all &= ok(
  "old behaviour for comparison (now + 14d) would have drifted to",
  show(due + 3 * day + 14 * day),
  show(due + 17 * day)
);

console.log("\n--- missed cycles still produce a future slot ---\n");
const dailyDue = due;
const daily = nextCycleOccurrence(TZ, 9, 0, dailyDue, 1, dailyDue + 40 * day);
all &= ok("daily reminder, cron 40 days late -> first slot after now", show(daily), show(due + 41 * day));

const weekly = nextCycleOccurrence(TZ, 9, 0, due, 7, due + 10 * day);
all &= ok("weekly reminder, cron 10 days late -> next boundary after now", show(weekly), show(due + 14 * day));

console.log("\n--- DST safety is preserved (Europe/Berlin spring forward) ---\n");
const bDue = Math.floor(Date.UTC(2026, 2, 28, 7, 0, 0) / 1000);
const bNext = nextCycleOccurrence("Europe/Berlin", 9, 0, bDue, 7, bDue);
console.log(`        Europe/Berlin due ${show(bDue)} -> next ${localTimeAt("Europe/Berlin", bNext).hour}:00`);
all &= ok("next slot is in the future", String(bNext > bDue), "true");

console.log(`\n${all ? "ALL PASS" : "SOME FAILED"}`);
process.exit(all ? 0 : 1);
