import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG as C } from "../src/config.js";
import { briefPrompt, interviewerSystemPrompt } from "../src/prompts.js";

const sess = (round, role_family) => ({ round, role_family, level: "mid", length_min: 20, brief: "" });

test("only the skills round allows technical questions, in every family", () => {
  for (const family of Object.keys(C.roleFamilies)) {
    for (const round of ["hr", "hm", "final"]) {
      assert.match(interviewerSystemPrompt(C, sess(round, family), "", "UTC"), /NO TECHNICAL OR JOB-KNOWLEDGE QUESTIONS/, `${family}/${round}`);
      assert.match(briefPrompt(C, { company: "A", jd: "", family, level: "mid", round }), /NO TECHNICAL OR JOB-KNOWLEDGE QUESTIONS/, `${family}/${round} brief`);
    }
    assert.doesNotMatch(interviewerSystemPrompt(C, sess("skills", family), "", "UTC"), /NO TECHNICAL/, `${family}/skills`);
  }
});

test("hiring-manager skills no longer score technical fundamentals", () => {
  for (const [k, f] of Object.entries(C.roleFamilies)) assert.ok(!f.hmSkills.some((s) => s.id === "fundamentals"), k);
});

test("voice-only interviews tell the interviewer there is no video", () => {
  assert.match(interviewerSystemPrompt(C, { ...sess("hm", "tech"), call_type: "voice" }, "", "UTC"), /by voice call \(audio only, no video\)/);
  assert.match(interviewerSystemPrompt(C, { ...sess("hm", "tech"), call_type: "video" }, "", "UTC"), /by video call/);
});
