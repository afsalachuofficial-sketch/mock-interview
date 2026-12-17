import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret, makeSessionCookie, clearSessionCookie, readSession, randomId } from "../src/security.js";

const S1 = "a".repeat(40), S2 = "b".repeat(40);
const env = { KEY_ENCRYPTION_SECRET: S1, SESSION_SECRET: S1 };
const reqWith = (cookie) => new Request("https://t.example/api/me", { headers: { Cookie: cookie } });
const pair = (setCookie) => setCookie.split(";")[0];

test("API key encryption round-trips and never stores the key in the clear", async () => {
  const { ciphertext, iv } = await encryptSecret(env, "AIza-secret-key", "u1:gemini");
  assert.ok(!ciphertext.includes("AIza"));
  assert.equal(await decryptSecret(env, ciphertext, iv, "u1:gemini"), "AIza-secret-key");
});

test("the same key encrypts differently each time (fresh IV)", async () => {
  const a = await encryptSecret(env, "same", "u1:gemini"), b = await encryptSecret(env, "same", "u1:gemini");
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

test("a stored key cannot be moved to another user or provider (AAD), or read with another secret", async () => {
  const { ciphertext, iv } = await encryptSecret(env, "k", "u1:gemini");
  await assert.rejects(() => decryptSecret(env, ciphertext, iv, "u2:gemini"));
  await assert.rejects(() => decryptSecret(env, ciphertext, iv, "u1:openai"));
  await assert.rejects(() => decryptSecret({ KEY_ENCRYPTION_SECRET: S2 }, ciphertext, iv, "u1:gemini"));
});

test("a tampered ciphertext is rejected", async () => {
  const { ciphertext, iv } = await encryptSecret(env, "k", "u1:gemini");
  const bytes = Buffer.from(ciphertext, "base64"); bytes[0] ^= 1;
  await assert.rejects(() => decryptSecret(env, bytes.toString("base64"), iv, "u1:gemini"));
});

test("secrets shorter than 32 characters are refused", async () => {
  await assert.rejects(() => encryptSecret({ KEY_ENCRYPTION_SECRET: "short" }, "k", "x"), /misconfigured/);
  await assert.rejects(() => makeSessionCookie({ SESSION_SECRET: "short" }, "u1", 0, true), /misconfigured/);
});

test("session cookie flags: HttpOnly, SameSite=Lax, Secure only over https, 7 days", async () => {
  const https = await makeSessionCookie(env, "u1", 0, true), http = await makeSessionCookie(env, "u1", 0, false);
  for (const c of [https, http]) { assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Lax/); assert.match(c, /Path=\//); assert.match(c, /Max-Age=604800/); }
  assert.match(https, /Secure/);
  assert.doesNotMatch(http, /Secure/);
  assert.match(clearSessionCookie(true), /Max-Age=0/);
});

test("a cookie signed with another secret is rejected", async () => {
  const c = pair(await makeSessionCookie({ SESSION_SECRET: S2 }, "u1", 0, true));
  assert.equal(await readSession(env, reqWith(c)), null);
});

test("an expired cookie is rejected", async () => {
  const c = pair(await makeSessionCookie(env, "u1", 0, true));
  const real = Date.now();
  const m = mock.method(Date, "now", () => real + 8 * 86400e3);
  try { assert.equal(await readSession(env, reqWith(c)), null); } finally { m.mock.restore(); }
});

test("a cookie with changed content (another user id) fails the signature", async () => {
  const c = pair(await makeSessionCookie(env, "u1", 0, true));
  const [payload, sig] = c.split("=")[1].split(".");
  const forged = Buffer.from(JSON.stringify({ u: "admin", e: Date.now() + 1e9, p: 0 })).toString("base64url");
  assert.equal(await readSession(env, reqWith(`mi_session=${forged}.${sig}`)), null);
  assert.ok(payload);
});

test("random ids are prefixed and unique", () => {
  const a = randomId("s_"), b = randomId("s_");
  assert.match(a, /^s_/); assert.notEqual(a, b);
});
