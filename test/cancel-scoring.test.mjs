import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, publicConfig } from "../src/config.js";

globalThis.document = { getElementById: () => null };
globalThis.location = { href: "" };
let hasResult = false;
const patches = [];
globalThis.fetch = async (url, o = {}) => {
  const ok = (d) => ({ ok: true, status: 200, json: async () => d });
  if (url.endsWith("/score-run") || url.endsWith("/camera")) {
    await new Promise((res, rej) => {
      const t = setTimeout(res, 5000);
      o.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); });
    });
    return ok({ run: {}, model: "m", provider: "p" });
  }
  if (o.method === "PATCH") { patches.push(JSON.parse(o.body)); return ok({ ok: true }); }
  return ok({ id: "s1", company: "Acme", transcript: [], callType: "video", family: "general", round: "hm", level: "junior", endedAt: 1, result: hasResult ? { total: 3 } : null });
};
const { scoreSession, cancelScoring, isScoring } = await import("../public/js/report.js");
const C = publicConfig(DEFAULT_CONFIG);

for (const [label, prev] of [["first score", false], ["re-score", true]]) {
  test(`stop scoring on a ${label} frees the claim and ends quickly`, async () => {
    hasResult = prev; patches.length = 0;
    const p = scoreSession(C, "s1", null);
    await new Promise((r) => setTimeout(r, 30));
    cancelScoring("s1");
    const res = await p;
    assert.equal(res.cancelled, true);
    assert.equal(isScoring("s1"), false);
    const last = patches.at(-1);
    assert.equal(last.status, prev ? "scored" : "scoring_failed");
    assert.equal(last.result, undefined, "never overwrites the earlier score");
  });
}
