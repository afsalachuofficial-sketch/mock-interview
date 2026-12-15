import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, publicConfig } from "../src/config.js";

// Minimal browser stand-ins so report.js can load in Node.
globalThis.document = { getElementById: () => null };
globalThis.location = { href: "" };
const sent = [];
globalThis.fetch = async (url, o = {}) => {
  sent.push((o.method || "GET") + " " + url);
  const ok = (d) => ({ ok: true, status: 200, json: async () => d });
  if (url.endsWith("/score-run")) { await new Promise((r) => setTimeout(r, 40)); return ok({ run: { skills: [], mustHaves: [], redFlags: [] }, model: "m", provider: "p" }); }
  if (url.endsWith("/camera")) return ok({ notes: [] });
  return ok({ id: "s1", company: "Acme", transcript: [], callType: "voice", family: "general", round: "hm", level: "junior", endedAt: 1 });
};
const { scoreSession, setScoringNotifier, isScoring } = await import("../public/js/report.js");
const C = publicConfig(DEFAULT_CONFIG);

test("scoring keeps running after the caller leaves, and the notifier fires once", async () => {
  const told = [];
  setScoringNotifier((x) => told.push(x));
  const first = scoreSession(C, "s1", null); // user starts scoring, then "navigates away" (never looks at the result)
  assert.equal(isScoring("s1"), true);
  const second = scoreSession(C, "s1", null); // user comes back: joins the same run
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b, a);
  assert.equal(sent.filter((s) => s.endsWith("/score-run")).length, C.scoring.runs, "no second set of scoring passes");
  assert.equal(told.length, 1);
  assert.equal(told[0].company, "Acme");
  assert.equal(isScoring("s1"), false);
});
