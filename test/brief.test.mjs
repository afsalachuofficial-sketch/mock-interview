import { test } from "node:test";
import assert from "node:assert/strict";
import { streamBrief } from "../src/providers.js";

const models = { fast: ["a", "b", "c"], text: ["a", "b", "c"], thinking: {} };
const limits = { firstMs: 60, idleMs: 60, lastStartMs: 1000 };
const chunk = (text, end) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, ...(end ? { finishReason: "STOP" } : {}) }] })}\n\n`;

/** plan[model] = status number, or a list of [delayMs, data]; "hang" never ends. */
function mockFetch(plan, aborted) {
  globalThis.fetch = async (url, { signal }) => {
    const model = /models\/([^:]+):/.exec(url)[1], p = plan[model];
    signal.addEventListener("abort", () => aborted.push(model));
    if (typeof p === "number") return new Response(JSON.stringify({ error: { message: "quota PerDay" } }), { status: p });
    return new Response(new ReadableStream({
      async start(c) {
        signal.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
        for (const [ms, data] of p) {
          await new Promise((r) => setTimeout(r, ms));
          if (signal.aborted || data === "hang") return;
          c.enqueue(new TextEncoder().encode(data));
        }
        c.close();
      },
    }));
  };
}
async function run(plan) {
  const aborted = [], events = [];
  mockFetch(plan, aborted);
  const out = await streamBrief({}, "gemini", "k", models, { prompt: "p", limits }, (e) => events.push(e));
  let text = "";
  for (const e of events) text = e.reset ? "" : text + e.t;
  return { out, text, events, aborted };
}

test("first model to write wins and the other is cancelled at once", async () => {
  const { out, text, aborted } = await run({ a: [[40, chunk("slow", true)]], b: [[5, chunk("fa")], [30, chunk("st", true)]] });
  assert.equal(out.model, "b");
  assert.equal(text, "fast");
  assert.equal(aborted[0], "a");
});

test("a model out of quota is replaced while the other keeps going", async () => {
  const { out } = await run({ a: 429, b: [[40, chunk("x", true)]], c: [[5, chunk("y", true)]] });
  assert.equal(out.model, "c");
});

test("two silent models time out and the next one is used", async () => {
  const { out, text } = await run({ a: [[500, "hang"]], b: [[500, "hang"]], c: [[5, chunk("ok", true)]] });
  assert.equal(out.model, "c");
  assert.equal(text, "ok");
});

test("a winner that stalls part way is thrown away", async () => {
  const { out, text, events } = await run({ a: [[5, chunk("half")], [500, "hang"]], b: [[30, chunk("whole", true)]], c: 429 });
  assert.equal(out.model, "b");
  assert.equal(text, "whole");
  assert.ok(events.some((e) => e.reset));
});

test("an answer cut off without a finish reason is not accepted", async () => {
  await assert.rejects(run({ a: [[5, chunk("half")]], b: 429, c: 429 }), (e) => e.attempts.length >= 3);
});
