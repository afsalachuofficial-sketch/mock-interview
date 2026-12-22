import test from "node:test";
import assert from "node:assert/strict";
import { generate } from "../src/providers.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const models = { text: ["m1"], search: [], fast: [], thinking: {} };
const sse = (objs) => objs.map((o) => `data: ${JSON.stringify(o)}\n\n`);
const gem = (t, fin) => ({ candidates: [{ content: { parts: [{ text: t }] }, ...(fin ? { finishReason: "STOP" } : {}) }] });

// A streaming response that sends one chunk every gapMs; waits for abort if chunks run out of time.
function streamRes(chunks, gapMs, signal) {
  let i = 0;
  const body = new ReadableStream({
    async pull(c) {
      if (i >= chunks.length) return c.close();
      await new Promise((r) => setTimeout(r, gapMs));
      if (signal?.aborted) return c.error(new DOMException("aborted", "AbortError"));
      c.enqueue(new TextEncoder().encode(chunks[i++]));
    },
  });
  return { ok: true, status: 200, body };
}
const hang = (signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
const lim = { firstSeconds: 0.3, idleSeconds: 0.3, totalSeconds: 60 };
const run = () => generate(DEFAULT_CONFIG, "gemini", "k", models, { prompt: "p", json: true, stream: lim });

test("steady stream longer than the idle limit still succeeds", async () => {
  // 6 chunks, 100 ms apart = 600 ms total, idle limit is 300 ms
  globalThis.fetch = async (u, o) => streamRes(sse([gem("{\"a\":", 0), gem("1", 0), gem("", 0), gem("", 0), gem("", 0), gem("}", 1)]), 100, o.signal);
  const out = await run();
  assert.equal(out.text, '{"a":1}');
  assert.ok(!out.attempts.includes("retry"));
});

test("a stalled first call is retried once and then succeeds", async () => {
  let calls = 0;
  globalThis.fetch = async (u, o) => (++calls === 1 ? hang(o.signal) : streamRes(sse([gem("{}", 1)]), 10, o.signal));
  const out = await run();
  assert.equal(calls, 2);
  assert.equal(out.text, "{}");
  assert.ok(out.attempts.includes("retry"));
});

test("two stalls in a row end in a timeout error after exactly one retry", async () => {
  let calls = 0;
  globalThis.fetch = async (u, o) => { calls++; return hang(o.signal); };
  await assert.rejects(run(), (e) => e.code === "timeout" && e.attempts.includes("retry"));
  assert.equal(calls, 2);
});

test("a stream that goes quiet part way times out (idle, not total)", async () => {
  let calls = 0;
  globalThis.fetch = async (u, o) => {
    calls++;
    const body = new ReadableStream({ async start(c) {
      c.enqueue(new TextEncoder().encode(sse([gem("{", 0)])[0]));
      await new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    } });
    return { ok: true, status: 200, body };
  };
  await assert.rejects(run(), (e) => e.code === "timeout");
  assert.equal(calls, 2);
});

test("no retry when too little of the total cap is left", async () => {
  let calls = 0;
  globalThis.fetch = async (u, o) => { calls++; return hang(o.signal); };
  await assert.rejects(generate(DEFAULT_CONFIG, "gemini", "k", models, { prompt: "p", stream: { firstSeconds: 0.2, idleSeconds: 0.2, totalSeconds: 30 } }), (e) => e.code === "timeout");
  assert.equal(calls, 1);
});

test("OpenAI and Anthropic event formats are read", async () => {
  globalThis.fetch = async (u, o) => streamRes(sse([{ type: "response.output_text.delta", delta: "{\"x\"" }, { type: "response.output_text.delta", delta: ":2}" }, { type: "response.completed" }]), 5, o.signal);
  assert.equal((await generate(DEFAULT_CONFIG, "openai", "k", models, { prompt: "p", stream: lim })).text, '{"x":2}');
  globalThis.fetch = async (u, o) => streamRes(sse([{ type: "content_block_delta", delta: { type: "text_delta", text: "{\"y\":3}" } }, { type: "message_stop" }]), 5, o.signal);
  assert.equal((await generate(DEFAULT_CONFIG, "anthropic", "k", models, { prompt: "p", stream: lim })).text, '{"y":3}');
});

test("Claude requests leave out temperature and use low effort only on Claude 5+", async () => {
  const bodies = [];
  globalThis.fetch = async (u, o) => { bodies.push(JSON.parse(o.body)); return Response.json({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "ok" }] }); };
  for (const m of ["claude-sonnet-5-6", "claude-haiku-4-5"]) {
    const out = await generate(DEFAULT_CONFIG, "anthropic", "k", { text: [m], search: [] }, { prompt: "p", temperature: 0.7 });
    assert.equal(out.text, "ok");
  }
  assert.ok(bodies.every((b) => !("temperature" in b)), "Claude 5+ answers temperature with a 400");
  assert.deepEqual(bodies[0].output_config, { effort: "low" });
  assert.equal(bodies[1].output_config, undefined);
});
