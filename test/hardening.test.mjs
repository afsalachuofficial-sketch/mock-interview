import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, mergeOverrides, loadConfig, clearConfigCache } from "../src/config.js";
import { FriendlyError } from "../src/providers.js";
import worker, { logFriendly, purgeInactiveUsers, PURGE_BATCH } from "../src/worker.js";

// Minimal D1 stand-in that records every statement.
function fakeDb({ configRows = [], users = [], failBatchFor = null, failConfig = false } = {}) {
  const log = { prepared: [], batches: [], inserts: [] };
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    all: async () => {
      log.prepared.push(sql);
      if (/FROM config/.test(sql)) { if (failConfig) throw new Error("d1 down"); return { results: configRows }; }
      if (/FROM users/.test(sql)) return { results: users.slice(0, args[1]) };
      return { results: [] };
    },
    first: async () => null,
    run: async () => { if (/INSERT INTO errors/.test(sql)) log.inserts.push(args); },
  });
  return { log, prepare: (sql) => stmt(sql), batch: async (list) => {
    log.batches.push(list.map((s) => s.sql));
    if (failBatchFor && list.some((s) => s.args[0] === failBatchFor)) throw new Error("boom");
  } };
}
const row = (key, v) => ({ key, value_json: typeof v === "string" ? v : JSON.stringify(v) });

/* ---- 1. config ---- */
test("a bad override row is ignored, good rows still apply, defaults stay untouched", () => {
  const before = JSON.stringify(DEFAULT_CONFIG);
  const { cfg, rejected } = mergeOverrides(DEFAULT_CONFIG, [
    row("retention", "{not json"), // broken JSON
    row("scoring", "a string"), // wrong type: object expected
    row("nonsense_key", { a: 1 }), // not a config section
    row("delivery", { wpmMin: 100 }), // good partial override
  ]);
  assert.deepEqual(rejected.sort(), ["nonsense_key", "retention", "scoring"]);
  assert.deepEqual(cfg.retention, DEFAULT_CONFIG.retention);
  assert.equal(cfg.delivery.wpmMin, 100);
  assert.equal(cfg.delivery.wpmMax, DEFAULT_CONFIG.delivery.wpmMax, "partial override keeps the other fields");
  assert.equal(JSON.stringify(DEFAULT_CONFIG), before, "defaults were not mutated");
});

test("a wrong-type field inside a section keeps the default for that field", () => {
  const { cfg } = mergeOverrides(DEFAULT_CONFIG, [row("delivery", { wpmMin: "fast", wpmMax: 200 })]);
  assert.equal(cfg.delivery.wpmMin, DEFAULT_CONFIG.delivery.wpmMin);
  assert.equal(cfg.delivery.wpmMax, 200);
});

test("loadConfig reads D1 once per minute, and a D1 failure serves the last good config", async () => {
  clearConfigCache();
  const db = fakeDb({ configRows: [row("delivery", { wpmMin: 99 })] });
  const a = await loadConfig({ DB: db });
  const b = await loadConfig({ DB: db });
  assert.equal(a, b);
  assert.equal(a.delivery.wpmMin, 99);
  assert.equal(db.log.prepared.filter((s) => /FROM config/.test(s)).length, 1);
  clearConfigCache();
  assert.equal((await loadConfig({ DB: fakeDb({ failConfig: true }) })), DEFAULT_CONFIG, "no cache and D1 down: defaults");
  clearConfigCache();
});

/* ---- 2. friendly error logging ---- */
test("provider failures are logged with provider, model and duration; user mistakes are not", async () => {
  const db = fakeDb();
  const e = Object.assign(new FriendlyError("timeout", "slow", 504), { provider: "gemini", model: "m1" });
  await logFriendly({ DB: db }, "u1", "/api/sessions/x/score-run", e, Date.now() - 1500);
  assert.equal(db.log.inserts.length, 1);
  assert.match(db.log.inserts[0][1], /^timeout \/api\/sessions\/x\/score-run gemini m1 \d+ms$/);
  await logFriendly({ DB: db }, "u1", "/api/x", new FriendlyError("rate_limited", "x", 429), Date.now());
  await logFriendly({ DB: db }, "u1", "/api/x", new Error("plain"), Date.now());
  assert.equal(db.log.inserts.length, 1);
});

/* ---- 3. cron ---- */
test("cleanup takes at most one batch and one failing account does not stop the rest", async () => {
  const users = Array.from({ length: 50 }, (_, i) => ({ id: "u" + i }));
  const db = fakeDb({ users, failBatchFor: "u3" });
  const res = await purgeInactiveUsers({ DB: db }, DEFAULT_CONFIG, Date.now());
  assert.equal(PURGE_BATCH, 20);
  assert.equal(db.log.batches.length, 20);
  assert.deepEqual(res, { deleted: 19, failed: 1 });
  assert.equal(db.log.inserts.length, 1, "the failure is written to the errors table");
});

/* ---- 4. OAuth callback ---- */
test("sign-in callback: Google unreachable redirects with an error instead of a 500", async () => {
  const db = fakeDb();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("network down"); };
  try {
    const req = new Request("https://t.example/api/auth/google/callback?state=s1&code=c1", { headers: { Cookie: "mi_oauth=s1.v1" } });
    const res = await worker.fetch(req, { DB: db, GOOGLE_CLIENT_ID: "id", SESSION_SECRET: "x".repeat(40), KEY_ENCRYPTION_SECRET: "x".repeat(40) }, { waitUntil() {} });
    assert.equal(res.status, 302);
    assert.match(res.headers.get("Location"), /signin_error=failed/);
  } finally { globalThis.fetch = realFetch; }
});

test("sign-in callback: a rejected token exchange redirects with an error", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({}) });
  try {
    const req = new Request("https://t.example/api/auth/google/callback?state=s1&code=c1", { headers: { Cookie: "mi_oauth=s1.v1" } });
    const res = await worker.fetch(req, { DB: fakeDb(), GOOGLE_CLIENT_ID: "id" }, { waitUntil() {} });
    assert.equal(res.status, 302);
    assert.match(res.headers.get("Location"), /signin_error=failed/);
  } finally { globalThis.fetch = realFetch; }
});
