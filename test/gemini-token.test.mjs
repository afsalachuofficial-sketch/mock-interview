import test from "node:test";
import assert from "node:assert/strict";
import { geminiLiveToken } from "../src/providers.js";

const setup = { systemInstruction: { parts: [{ text: "hi" }] }, generationConfig: { responseModalities: ["AUDIO"] } };
function withFetch(handler, fn) {
  const real = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); calls.push(b); return handler(b, calls.length); };
  return fn(calls).finally(() => { globalThis.fetch = real; });
}
const ok = () => new Response(JSON.stringify({ name: "tok" }), { status: 200 });
const bad = () => new Response('{"error":{"message":"Unknown name"}}', { status: 400 });

test("a token that locks the interviewer setup reports locked: true", () => withFetch(ok, async (calls) => {
  const t = await geminiLiveToken("k", "m", 10, setup);
  assert.equal(t.locked, true);
  assert.ok(calls[0].bidiGenerateContentSetup.systemInstruction);
}));

test("when Google rejects the locked config, the fallback token reports locked: false with Google's reason", () => withFetch((b) => (b.bidiGenerateContentSetup.systemInstruction ? bad() : ok()), async () => {
  const t = await geminiLiveToken("k", "m", 10, setup);
  assert.equal(t.locked, false);
  assert.match(t.firstError, /Unknown name/);
  assert.equal(t.token, "tok");
}));
