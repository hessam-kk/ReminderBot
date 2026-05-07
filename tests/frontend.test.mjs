// Frontend harness: loads public/app.js in a vm with a minimal DOM stub and
// exercises the modal logic that the audit flagged (#2, #3).
import fs from "node:fs";
import vm from "node:vm";

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  contains(c) { return this.set.has(c); }
  toggle(c, force) {
    const on = force === undefined ? !this.set.has(c) : !!force;
    if (on) this.set.add(c); else this.set.delete(c);
    return on;
  }
  toString() { return [...this.set].join(" "); }
}

class FakeEl {
  constructor(sel = "") {
    this.sel = sel;
    this.classList = new FakeClassList(this);
    this.dataset = {};
    this.style = {};
    this.children = [];
    this._value = "";
    this.innerHTML = "";
    this.textContent = "";
    this.disabled = false;
    this.type = "";
    this.autocomplete = "";
    this.handlers = {};
  }
  get value() { return this._value; }
  set value(v) { this._value = v; }
  get className() { return this.classList.toString(); }
  set className(v) {
    this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  removeEventListener() {}
  setAttribute() {}
  removeAttribute() {}
  getAttribute() { return null; }
  appendChild(c) { this.children.push(c); return c; }
  focus() {}
  closest(sel) { return el(sel); }
  querySelector(sel) { return new FakeEl(sel); }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
}

const els = new Map();
function el(sel) {
  if (!els.has(sel)) els.set(sel, new FakeEl(sel));
  return els.get(sel);
}

// The four .field groups of the add/interval modal, in document order.
const modalFields = [0, 1, 2, 3].map(() => new FakeEl(".field"));
const chips = [];

const document = {
  documentElement: new FakeEl("html"),
  body: new FakeEl("body"),
  querySelector: (sel) => el(sel),
  querySelectorAll: (sel) => {
    if (sel === "#modal-form .field") return modalFields;
    if (sel === ".tab") return [el(".tab1"), el(".tab2"), el(".tab3")];
    if (sel === ".ltab") return [];
    if (sel === ".chip") return chips;
    return [];
  },
  createElement: () => {
    const e = new FakeEl("created");
    const orig = e.appendChild.bind(e);
    e.appendChild = (c) => { chips.push(c); return orig(c); };
    return e;
  },
  addEventListener: () => {},
};

const ctx = {
  console,
  document,
  window: { matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  location: { reload: () => {} },
  fetch: async () => { throw new Error("network disabled in harness"); },
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  Date,
  Math,
  JSON,
  Promise,
  Error,
};
ctx.globalThis = ctx;
ctx.el = el;
vm.createContext(ctx);

const src = fs.readFileSync("public/app.js", "utf8");
vm.runInContext(src, ctx);

const run = (expr) => vm.runInContext(expr, ctx);

let all = true;
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  all = all && pass;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
  if (!pass) console.log(`        got ${JSON.stringify(actual)}  want ${JSON.stringify(expected)}`);
};

// Seed the metadata the API would return.
run('state.meta = { intervals: [{days:1,label:"Every day"},{days:7,label:"Every week"},{days:14,label:"Every 2 weeks"},{days:30,label:"Every month"}], tzPresets: [], startOptions: [{offset:0,label:"Today"},{offset:7,label:"1 week ago"}] };');

console.log("--- FINDING #2: the New reminder modal must not start on an invalid interval ---\n");
run("initModalDefaults();");
check("modalVals.interval is null (not 0)", run("modalVals.interval"), null);
check("no interval chip is pre-selected", run(`document.querySelector("#f-interval-chips").children.filter(c => c.classList.contains("active")).length`), 0);
check("the start chip 'Today' is selected", run(`document.querySelector("#f-start-chips").children.filter(c => c.classList.contains("active")).map(c => c.textContent)`), ["Today"]);
check("the time chip 09:00 is selected", run(`document.querySelector("#f-time-chips").children.filter(c => c.classList.contains("active")).map(c => c.textContent)`), ["09:00"]);

console.log("\n--- submitting without picking an interval shows a friendly error, not a server 400 ---\n");
run('el("#f-title").value = "Vitamin D";');
const submitHandler = run('document.querySelector("#modal-form").handlers.submit[0]');
await submitHandler({ preventDefault() {} });
await new Promise((r) => setTimeout(r, 50));
check("modal error message", run('document.querySelector("#modal-error").textContent'), "Pick how often.");

console.log("\n--- FINDING #3: the Interval editor preselects the reminder's current interval ---\n");
run('state.reminders = [{ id: 42, intervalDays: 14, title: "x", hour: 9, minute: 0, nextDue: 0, active: true, streak: 0, bestStreak: 0 }];');
run("openIntervalModal(42);");
check("modalVals.interval is the current interval", run("modalVals.interval"), 14);
check("the matching chip is selected", run(`document.querySelector("#f-interval-chips").children.filter(c => c.classList.contains("active")).map(c => c.textContent)`), ["Every 2 weeks"]);

console.log("\n--- the Interval editor of a reminder with a custom interval ---\n");
run('state.reminders = [{ id: 43, intervalDays: 3, title: "y", hour: 9, minute: 0, nextDue: 0, active: true, streak: 0, bestStreak: 0 }];');
run("openIntervalModal(43);");
check("modalVals.interval is the custom interval", run("modalVals.interval"), 3);

console.log("\n--- a reminder whose interval is not a preset ---\n");
run('state.reminders = [{ id: 44, intervalDays: 45, title: "z", hour: 9, minute: 0, nextDue: 0, active: true, streak: 0, bestStreak: 0 }];');
run("openIntervalModal(44);");
check("modalVals.interval is the custom interval", run("modalVals.interval"), 45);

console.log(`\n${all ? "ALL PASS" : "SOME FAILED"}`);
process.exit(all ? 0 : 1);
