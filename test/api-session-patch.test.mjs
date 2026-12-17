import test from "node:test";
import assert from "node:assert/strict";
import worker, { rateLimit } from "../src/worker.js";
import { makeSessionCookie } from "../src/security.js";
import { clearConfigCache } from "../src/config.js";

const SECRET = "s".repeat(40);
const ORIGIN = "https://t.example";

/* In-memory stand-in for the few D1 statements these routes use. */
function fakeDb({ sessions = {}, rateCount = 1 } = {}) {
  const db = { sessions, updates: [], inserts: [], rateCount, rateBuckets: [] };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => {
      if (/FROM users WHERE id/.test(sql)) return { session_epoch: 0 };
      if (/INSERT INTO rate/.test(sql)) { db.rateBuckets.push(args[1]); return { count: typeof db.rateCount === "function" ? db.rateCount(args[1]) : db.rateCount }; }
      if (/FROM sessions WHERE id = \? AND user_id = \?/.test(sql)) { const s = db.sessions[args[0]]; return s && s.user_id === args[1] ? { ...s } : null; }
      return null;
    },
    all: async () => ({ results: [] }),
    run: async () => {
      if (/^UPDATE sessions SET status = 'scoring'/.test(sql)) {
        const s = db.sessions[args[1]];
        const ok = s && s.user_id === args[2] && !(s.status === "scoring" && s.updated_at > args[3]);
        if (ok) { s.status = "scoring"; s.updated_at = args[0]; }
        return { meta: { changes: ok ? 1 : 0 } };
      }
      const m = /^UPDATE sessions SET (.+) WHERE id = \? AND user_id = \?/.exec(sql);
      if (m) {
        const cols = m[1].split(", ").map((c) => c.replace(" = ?", ""));
        const s = db.sessions[args[args.length - 2]];
        if (s && s.user_id === args[args.length - 1]) { cols.forEach((c, i) => { s[c] = args[i]; }); db.updates.push(cols); }
        return { meta: { changes: 1 } };
      }
      if (/^INSERT/.test(sql)) db.inserts.push(sql);
      return { meta: { changes: 1 } };
    },
  });
  db.prepare = (sql) => stmt(sql);
  return db;
}
const baseSession = (over = {}) => ({ id: "s1", user_id: "u1", status: "in_call", transcript_json: "[]", updated_at: 0, ended_at: null, ...over });
const turn = (i, role = i % 2 ? "candidate" : "interviewer") => ({ role, text: "t" + i, start: i, end: i + 1 });
async function patch(db, body, { user = "u1", id = "s1", cookie = true, headers = {} } = {}) {
  clearConfigCache();
  const env = { SESSION_SECRET: SECRET, KEY_ENCRYPTION_SECRET: SECRET, DB: db };
  const c = cookie ? (await makeSessionCookie(env, user, 0, true)).split(";")[0] : "";
  const req = new Request(`${ORIGIN}/api/sessions/${id}`, { method: "PATCH", headers: { Origin: ORIGIN, "X-Requested-With": "mi", "Content-Type": "application/json", ...(c ? { Cookie: c } : {}), ...headers }, body: JSON.stringify(body) });
  return worker.fetch(req, env, { waitUntil() {} });
}
const stored = (db, id = "s1") => JSON.parse(db.sessions[id].transcript_json);

/* ---- ownership and access ---- */
test("PATCH without a sign-in answers 401 and changes nothing", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  assert.equal((await patch(db, { status: "scored" }, { cookie: false })).status, 401);
  assert.equal(db.updates.length, 0);
});

test("PATCH on another user's interview answers 404 and changes nothing", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ user_id: "u2" }) } });
  const r = await patch(db, { transcript: [turn(1)], status: "scored" }, { user: "u1" });
  assert.equal(r.status, 404);
  assert.equal(db.updates.length, 0);
  assert.equal(db.sessions.s1.status, "in_call");
});

test("PATCH on an unknown interview answers 404", async () => {
  assert.equal((await patch(fakeDb(), { status: "scored" }, { id: "nope" })).status, 404);
});

test("PATCH from another origin or without the header is blocked before any work", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  assert.equal((await patch(db, {}, { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await patch(db, {}, { headers: { "X-Requested-With": "x" } })).status, 403);
  assert.equal(db.updates.length, 0);
});

/* ---- validation ---- */
test("an unknown status or mode is ignored, a known one is saved", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  await patch(db, { status: "hacked", mode: "weird" });
  assert.equal(db.sessions.s1.status, "in_call");
  assert.ok(!db.updates[0].includes("status") && !db.updates[0].includes("mode"));
  await patch(db, { status: "scored", mode: "backup" });
  assert.equal(db.sessions.s1.status, "scored");
  assert.equal(db.sessions.s1.mode, "backup");
});

test("transcript turns are cleaned: role forced to interviewer or candidate, text capped, junk dropped to defaults", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  await patch(db, { transcript: [{ role: "admin", text: "x".repeat(30000), start: "a", end: null }, null] });
  const t = stored(db);
  assert.equal(t[0].role, "candidate");
  assert.equal(t[0].text.length, 20000);
  assert.equal(t[0].start, 0);
  assert.equal(t[1].text, "");
});

test("an oversized transcript is refused with 413 and nothing is saved", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  const big = Array.from({ length: 20 }, (_, i) => ({ ...turn(i), text: "x".repeat(20000) }));
  assert.equal((await patch(db, { transcript: big })).status, 413);
  assert.equal(db.updates.length, 0);
});

test("an oversized report is refused with 413", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  assert.equal((await patch(db, { result: { x: "y".repeat(160000) } })).status, 413);
});

test("only one scoring claim wins; the second gets 409; a stale claim can be retaken", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ status: "in_call" }) } });
  assert.equal((await patch(db, { status: "scoring" })).status, 200);
  assert.equal((await patch(db, { status: "scoring" })).status, 409);
  db.sessions.s1.updated_at = Date.now() - 300000; // older than the 270 s lock
  assert.equal((await patch(db, { status: "scoring" })).status, 200);
});

/* ---- append-only autosave ---- */
test("full save (no transcriptFrom) replaces the stored transcript", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify([turn(0), turn(1), turn(2)]) }) } });
  await patch(db, { transcript: [turn(7)] });
  assert.deepEqual(stored(db).map((t) => t.text), ["t7"]);
});

test("append save keeps earlier turns and adds the new ones", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify([turn(0), turn(1)]) }) } });
  await patch(db, { transcript: [turn(1), turn(2), turn(3)], transcriptFrom: 1 });
  assert.deepEqual(stored(db).map((t) => t.text), ["t0", "t1", "t2", "t3"]);
});

test("the last turn grows between saves: resending it replaces it, not duplicates it", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  await patch(db, { transcript: [turn(0), { ...turn(1), text: "hel" }], transcriptFrom: 0 });
  await patch(db, { transcript: [{ ...turn(1), text: "hello there" }, turn(2)], transcriptFrom: 1 });
  assert.deepEqual(stored(db).map((t) => t.text), ["t0", "hello there", "t2"]);
});

test("a retry of the same save changes nothing (idempotent)", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify([turn(0)]) }) } });
  const body = { transcript: [turn(0), turn(1)], transcriptFrom: 0 };
  await patch(db, body); const once = db.sessions.s1.transcript_json;
  await patch(db, body);
  assert.equal(db.sessions.s1.transcript_json, once);
});

test("a gap (from beyond what is stored), or a bad index, answers 409 and keeps the stored turns", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify([turn(0), turn(1)]) }) } });
  for (const from of [3, -1, 1.5, "x"]) {
    const r = await patch(db, { transcript: [turn(9)], transcriptFrom: from });
    assert.equal(r.status, 409, String(from));
    assert.equal((await r.json()).error.code, "transcript_gap");
  }
  assert.equal(stored(db).length, 2);
});

test("after a 409 the browser's full resend restores everything", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify([turn(0)]) }) } });
  assert.equal((await patch(db, { transcript: [turn(4)], transcriptFrom: 4 })).status, 409);
  await patch(db, { transcript: [0, 1, 2, 3, 4].map((i) => turn(i)), transcriptFrom: 0 });
  assert.equal(stored(db).length, 5);
});

test("the stored transcript never grows past 2000 turns", async () => {
  const db = fakeDb({ sessions: { s1: baseSession({ transcript_json: JSON.stringify(Array.from({ length: 1999 }, (_, i) => ({ ...turn(i), text: "a" }))) }) } });
  await patch(db, { transcript: [turn(1), turn(2), turn(3)].map((t) => ({ ...t, text: "b" })), transcriptFrom: 1999 });
  assert.equal(stored(db).length, 2000);
});

/* ---- rate limits ---- */
test("rateLimit allows up to the limit and answers 429 beyond it", async () => {
  const mk = (n) => ({ prepare: () => ({ bind: () => ({ first: async () => ({ count: n }) }) }) });
  await rateLimit({ DB: mk(5) }, "u1", "x", 5, 60);
  await assert.rejects(() => rateLimit({ DB: mk(6) }, "u1", "x", 5, 60), (e) => e.code === "rate_limited" && e.status === 429);
});

test("the hourly write budget blocks a signed-in user's PATCH with 429 and writes nothing", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() }, rateCount: (bucket) => (bucket === "writes" ? 1001 : 1) });
  const r = await patch(db, { status: "scored" });
  assert.equal(r.status, 429);
  assert.equal(db.updates.length, 0);
  assert.ok(db.rateBuckets.includes("writes"));
});

test("GET requests do not use the write budget", async () => {
  const db = fakeDb({ sessions: { s1: baseSession() } });
  const env = { SESSION_SECRET: SECRET, KEY_ENCRYPTION_SECRET: SECRET, DB: db };
  const c = (await makeSessionCookie(env, "u1", 0, true)).split(";")[0];
  await worker.fetch(new Request(`${ORIGIN}/api/sessions/s1`, { headers: { Cookie: c } }), env, { waitUntil() {} });
  assert.ok(!db.rateBuckets.includes("writes"));
});
