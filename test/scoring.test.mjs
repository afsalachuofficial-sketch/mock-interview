import { test } from "node:test";
import assert from "node:assert/strict";
import { combineRuns, quoteVerified, deliveryMetrics, norm } from "../public/js/scoring.js";
import { DEFAULT_CONFIG, publicConfig } from "../src/config.js";

const C = publicConfig(DEFAULT_CONFIG);
const transcript = [
  { role: "interviewer", text: "Tell me about a project.", start: 0, end: 2000 },
  { role: "candidate", text: "I built a todo app with React and Node and I wrote the REST API myself and deployed it on Render", start: 2000, end: 12000 },
  { role: "interviewer", text: "How did you debug issues?", start: 12000, end: 14000 },
  { role: "candidate", text: "um I used console logs and the network tab and I fixed a CORS bug by adding the right headers", start: 14000, end: 24000 },
];
const words = norm(transcript.filter((t) => t.role === "candidate").map((t) => t.text).join(" ")).split(" ");

test("quote verification", () => {
  assert.ok(quoteVerified("I wrote the REST API myself", words));
  assert.ok(quoteVerified("I fixed a CORS bug by adding the headers", words)); // small differences tolerated
  assert.ok(!quoteVerified("I led a team of ten engineers", words));
});

test("combine runs: unverified quotes don't score; verdict uses practice labels", () => {
  const sess = { family: "tech", round: "skills", level: "fresher" };
  const run = (s) => ({
    mustHaves: ["fundamentals", "debugging"],
    skills: [
      { id: "fundamentals", score: s, evidence: ["I wrote the REST API myself"] },
      { id: "debugging", score: s, evidence: ["I fixed a CORS bug by adding the right headers"] },
      { id: "explain", score: 5, evidence: ["I invented the internet"] },
      { id: "communication", score: 3, evidence: ["I built a todo app with React and Node"] },
    ],
  });
  const r = combineRuns(C, sess, [run(3), run(4)], transcript);
  const f = r.skills.find((x) => x.id === "fundamentals");
  assert.equal(f.score, 3.5);
  assert.equal(r.skills.find((x) => x.id === "explain").score, null);
  assert.ok(Object.values(C.scoring.verdictLabels).includes(r.verdict));
  assert.equal(r.verdictKey, "yes");
  assert.equal(r.level, "Ready at this level");
});

test("red flag needs a verified quote in most runs", () => {
  const sess = { family: "tech", round: "skills", level: "junior" };
  const base = { mustHaves: [], skills: [{ id: "fundamentals", score: 4, evidence: ["I wrote the REST API myself"] }] };
  const flagged = { ...base, redFlags: [{ flag: C.scoring.redFlags[0], quote: "I wrote the REST API myself" }] };
  assert.equal(combineRuns(C, sess, [flagged, base], transcript).redFlags[0].confirmed, false);
  assert.equal(combineRuns(C, sess, [flagged, flagged], transcript).verdictKey, "strongno");
});

test("delivery metrics", () => {
  const d = deliveryMetrics(C, transcript);
  assert.equal(d.answers, 2);
  assert.ok(d.avgWpm > 0);
  assert.equal(d.notes.length, 4);
});

test("no personal data in config", async () => {
  // SHA-256 of lower-case words that must never appear (kept hashed so this public file doesn't list them).
  const banned = new Set(["7335d8b0ab887b5d00cf4e21f5bb8ca2805d53ab4ba000ced25802f6f439271d", "b7c80098e533637b328f6db6b70959d06a1dae8fc6368e9a7ce35c06a575c8d3", "27652cad4994c0cc628413940eeb56600c86cfc35447c3c775d67610bb27aa61", "b933ef6f1f8c0d87e64bc357cfb739c01e97b49f9a643d4bb41d7dd7c6bddb0a", "1244b3bff02ad090cd4d74966ff0a2b014737ff4810c4730d321d5a3784a3607"]);
  const { createHash } = await import("node:crypto");
  const words = new Set(JSON.stringify(DEFAULT_CONFIG).toLowerCase().split(/[^a-z]+/));
  for (const w of words) assert.ok(!banned.has(createHash("sha256").update(w).digest("hex")), "banned word found");
});

import { geminiThinking } from "../src/providers.js";
test("gemini thinking levels and search models stay current", () => {
  const G = DEFAULT_CONFIG.models.gemini;
  assert.deepEqual(geminiThinking("gemini-3.8-flash", G.thinking), { thinkingLevel: "low" });
  assert.deepEqual(geminiThinking("gemini-3.6-flash", G.thinking), { thinkingLevel: "minimal" });
  assert.deepEqual(geminiThinking("gemini-4-argon", G.thinking), { thinkingLevel: "low" });
  assert.deepEqual(geminiThinking("gemini-2.5-flash", G.thinking), { thinkingBudget: 0 });
  assert.equal(geminiThinking("gemini-3.1-flash-live-preview", G.thinking), null);
  assert.ok(G.search.length && G.search.every((m) => !/^gemini-2\./.test(m)), "search list must not rely on shut-down 2.x models");
  for (const m of G.fast) assert.ok(G.search.includes(m) || G.text.includes(m));
});
