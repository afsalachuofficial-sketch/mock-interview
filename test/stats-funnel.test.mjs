import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { NEW_RETURNING_SQL } from "../src/worker.js";
import { funnelSteps } from "../public/js/funnel.js";

test("wrangler sends the home page to the Worker so visits are counted", () => {
  const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const first = JSON.parse(text).assets.run_worker_first;
  for (const p of ["/api/*", "/", "/index.html"]) assert.ok(first.includes(p), p);
});

test("a real page load on / is counted, an asset or bot is not", async () => {
  const sql = [];
  const env = {
    SESSION_SECRET: "s".repeat(40),
    ASSETS: { fetch: async () => new Response("page") },
    DB: { prepare: (q) => ({ bind: () => ({ run: async () => { sql.push(q); } }) }) },
  };
  const hit = async (headers) => {
    const waits = [];
    const res = await worker.fetch(new Request("https://t.example/", { headers }), env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    assert.equal(await res.text(), "page");
  };
  await hit({ "Sec-Fetch-Dest": "document", "User-Agent": "Mozilla/5.0 Safari" });
  assert.equal(sql.length, 1);
  await hit({ "Sec-Fetch-Dest": "script", "User-Agent": "Mozilla/5.0 Safari" });
  await hit({ "Sec-Fetch-Dest": "document", "User-Agent": "Googlebot/2.1" });
  assert.equal(sql.length, 1);
});

test("first interview of a user is New, later ones are Returning", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, name TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL)");
  const add = (u, name, iso) => db.prepare("INSERT INTO events (user_id, name, created_at) VALUES (?, ?, ?)").run(u, name, Date.parse(iso));
  add("a", "call_started", "2026-12-10T10:00:00Z"); // a: new on the 10th
  add("a", "call_started", "2026-12-11T10:00:00Z"); // a: returning on the 11th
  add("b", "call_started", "2026-12-11T11:00:00Z"); // b: new on the 11th
  add("b", "call_started", "2026-12-11T12:00:00Z"); // b: returning, same day
  add("b", "scored", "2026-12-11T12:30:00Z");        // other events ignored
  const rows = Object.fromEntries(db.prepare(NEW_RETURNING_SQL).all("2026-12-11").map((r) => [r.day, r]));
  assert.equal(rows["2026-12-10"], undefined, "days before the window are left out");
  assert.deepEqual([rows["2026-12-11"].newc, rows["2026-12-11"].retc], [1, 2]);
  // a user's earlier history still counts when the window starts later
  const all = Object.fromEntries(db.prepare(NEW_RETURNING_SQL).all("2026-12-10").map((r) => [r.day, r]));
  assert.deepEqual([all["2026-12-10"].newc, all["2026-12-10"].retc], [1, 0]);
});

test("funnel totals and % lost between steps", () => {
  const days = [
    { visitors: 60, signinClicks: 20, signups: 10, started: 6, completed: 3, scored: 3 },
    { visitors: 40, signinClicks: 0, signups: 0, started: 0, completed: 0, scored: 0 },
  ];
  const s = funnelSteps(days);
  assert.deepEqual(s.map((x) => x.count), [100, 20, 10, 6, 3, 3]);
  assert.deepEqual(s.map((x) => x.lost), [null, 80, 50, 40, 50, 0]);
  assert.equal(funnelSteps([{}])[2].lost, 0, "empty data does not divide by zero");
});

test("clicking Sign in with Google is counted, but not from the stats page", async () => {
  const events = [];
  const env = {
    GOOGLE_CLIENT_ID: "x.apps.googleusercontent.com",
    DB: { prepare: (q) => ({ bind: (...a) => ({ run: async () => { if (/INSERT INTO events/.test(q)) events.push(a[1]); return { meta: { changes: 1 } }; }, first: async () => null, all: async () => ({ results: [] }) }) }) },
  };
  const go = (headers) => worker.fetch(new Request("https://t.example/api/auth/google/start", { headers }), env, { waitUntil() {} });
  const res = await go({});
  assert.equal(res.status, 302);
  assert.deepEqual(events, ["signin_click"]);
  await go({ Referer: "https://t.example/admin" });
  assert.equal(events.length, 1);
});

test("admin.html hides everything owner-only until the stats load", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  assert.match(html, /<h2 class="hidden">Funnel/);
  assert.match(html, /<div id="funnel" class="stat-cards hidden">/);
  assert.match(html, /<p class="muted hidden">Days are/);
});
