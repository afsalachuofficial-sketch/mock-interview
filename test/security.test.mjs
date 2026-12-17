import test from "node:test";
import assert from "node:assert/strict";
import { readSession, makeSessionCookie } from "../src/security.js";
import worker from "../src/worker.js";

const SECRET = "x".repeat(40);
const env = { SESSION_SECRET: SECRET, KEY_ENCRYPTION_SECRET: SECRET };
const req = (cookie) => new Request("https://t.example/api/me", { headers: cookie ? { Cookie: cookie } : {} });

test("a garbled session cookie means signed out, not a server error", async () => {
  for (const c of ["mi_session=!!!.???", "mi_session=abc", "mi_session=.", "mi_session=a.b.c", "mi_session=%%%.%%%"]) {
    assert.equal(await readSession(env, req(c)), null, c);
  }
});

test("a valid cookie reads back, a tampered one does not", async () => {
  const set = await makeSessionCookie(env, "u1", 3, true);
  const val = set.split(";")[0];
  assert.deepEqual(await readSession(env, req(val)), { uid: "u1", epoch: 3 });
  assert.equal(await readSession(env, req(val.slice(0, -2) + "xx")), null);
});

test("a missing server secret is still reported, not hidden as signed out", async () => {
  await assert.rejects(() => readSession({}, req("mi_session=a.b")), /misconfigured/);
});

test("API with a garbled cookie answers 401 and writes nothing to the database", async () => {
  let writes = 0;
  const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => { writes++; } }), all: async () => ({ results: [] }) }) };
  const res = await worker.fetch(req("mi_session=!!!.???"), { ...env, DB: db }, { waitUntil() {} });
  assert.equal(res.status, 401);
  assert.equal(writes, 0);
});

test("state-changing API calls from another origin are blocked", async () => {
  const r = new Request("https://t.example/api/errors", { method: "POST", headers: { Origin: "https://evil.example", "X-Requested-With": "mi" }, body: "{}" });
  assert.equal((await worker.fetch(r, env, { waitUntil() {} })).status, 403);
});

test("dev login does not exist in the production worker, even with DEV_LOGIN set", async () => {
  const res = await worker.fetch(new Request("https://t.example/api/auth/dev"), { ...env, DEV_LOGIN: "1" }, { waitUntil() {} });
  assert.equal(res.status, 404);
});
