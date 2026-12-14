/* Scoring helpers that run in the browser: round skills, delivery metrics,
   quote verification, and combining several AI scoring runs into one result. */

export function roundsOf(C, round) { return round === "full" ? C.fullLoop.map((x) => x.round) : [round]; }

export function roundSkills(C, family, round) {
  const fam = C.roleFamilies[family] || C.roleFamilies.general;
  if (round === "hm") return fam.hmSkills;
  if (round === "skills") return fam.skillsRound.skills;
  return (C.rounds[round] && C.rounds[round].skills) || [];
}
export function roundLabel(C, family, round) {
  if (round === "full") return "Full loop";
  const fam = C.roleFamilies[family] || C.roleFamilies.general;
  if (round === "skills") return fam.skillsRound.label;
  return C.rounds[round]?.label || round;
}
export function skillsFor(C, family, round) {
  const seen = new Set(), list = [];
  for (const r of roundsOf(C, round)) for (const s of roundSkills(C, family, r)) if (!seen.has(s.id)) { seen.add(s.id); list.push(s); }
  return list;
}

export const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

/** True if the quote (allowing small transcription differences) appears in the candidate's words. */
export function quoteVerified(quote, candidateWords) {
  const q = norm(quote).split(" ").filter(Boolean);
  if (q.length < 3) return false;
  const hay = " " + candidateWords.join(" ") + " ";
  if (hay.includes(" " + q.join(" ") + " ")) return true;
  const L = q.length;
  for (let i = 0; i + L <= candidateWords.length; i++) {
    const win = new Map();
    for (let j = i; j < i + L; j++) win.set(candidateWords[j], (win.get(candidateWords[j]) || 0) + 1);
    let hit = 0;
    for (const w of q) { const c = win.get(w); if (c) { hit++; win.set(w, c - 1); } }
    if (hit / L >= 0.85) return true;
  }
  return false;
}

/** Pace, fillers, hedges, answer length. Advice only, never scored. */
export function deliveryMetrics(C, transcript) {
  const D = C.delivery;
  const answers = transcript.filter((t) => t.role === "candidate");
  const per = answers.map((t) => {
    const words = norm(t.text).split(" ").filter(Boolean);
    const secs = Math.max(1, ((t.end || 0) - (t.start || 0)) / 1000);
    const textN = " " + norm(t.text) + " ";
    const count = (list) => list.reduce((n, w) => n + (textN.split(" " + w + " ").length - 1), 0);
    return {
      words: words.length, secs, wpm: secs >= 8 ? Math.round(words.length / (secs / 60)) : null,
      fillers: count(D.fillers), hedges: count(D.hedges),
      i: count(["i", "i m", "i ve", "my", "me"]), we: count(["we", "we re", "we ve", "our", "us"]),
    };
  });
  const sum = (k) => per.reduce((n, p) => n + (p[k] || 0), 0);
  const wpms = per.map((p) => p.wpm).filter((x) => x && x < 400);
  const avgWpm = wpms.length ? Math.round(wpms.reduce((a, b) => a + b, 0) / wpms.length) : null;
  const long = per.filter((p) => p.secs > D.longAnswerSeconds).length;
  const totalWords = sum("words");
  const weOnly = per.filter((p) => p.we > 0 && p.i === 0).length;
  const per100 = (k) => (totalWords ? (sum(k) / totalWords * 100).toFixed(1) : "0");
  return {
    answers: per.length, avgWpm, long,
    notes: [
      avgWpm == null ? "Not enough speech to measure pace." :
        avgWpm < D.wpmMin ? `Your pace was about ${avgWpm} words a minute, which is slow (normal is ${D.wpmMin} to ${D.wpmMax}). Start with the answer, then explain.` :
        avgWpm > D.wpmMax ? `Your pace was about ${avgWpm} words a minute, which is fast (normal is ${D.wpmMin} to ${D.wpmMax}). Slow down on numbers and key points.` :
        `Your pace was about ${avgWpm} words a minute, which is normal (${D.wpmMin} to ${D.wpmMax}).`,
      long ? `${long} answer(s) ran over ${Math.round(D.longAnswerSeconds / 60)} minutes. Aim for ${D.idealAnswerSeconds[0]} to ${D.idealAnswerSeconds[1]} seconds.` : `No answer ran over ${Math.round(D.longAnswerSeconds / 60)} minutes.`,
      `Filler words: about ${per100("fillers")} per 100 words. Hedging words ("I think", "maybe"): about ${per100("hedges")} per 100 words.`,
      weOnly ? `${weOnly} answer(s) said "we" with no "I". Say what you did yourself.` : `You used "I" where it mattered.`,
    ],
    note: "Advice only, not part of the score. Pace is estimated from speech-to-text timing. Accent and grammar are never scored.",
  };
}

/** Average the runs, keep only verified quotes, apply the verdict rules. */
export function combineRuns(C, sess, runs, transcript) {
  const S = C.scoring;
  const skills = skillsFor(C, sess.family, sess.round).concat([S.communicationSkill]);
  const candWords = norm(transcript.filter((t) => t.role === "candidate").map((t) => t.text).join(" ")).split(" ").filter(Boolean);
  const out = [];
  for (const sk of skills) {
    const perRun = runs.map((r) => (r.skills || []).find((x) => x && x.id === sk.id)).filter(Boolean);
    const scores = [], evidence = [], unverified = [];
    let reason = "", a5 = "";
    for (const p of perRun) {
      const ev = (Array.isArray(p.evidence) ? p.evidence : []).filter((q) => typeof q === "string");
      const good = ev.filter((q) => quoteVerified(q, candWords));
      ev.filter((q) => !good.includes(q)).forEach((q) => unverified.push(q));
      good.forEach((q) => { if (!evidence.some((e) => norm(e) === norm(q))) evidence.push(q); });
      const sc = Number(p.score);
      if (p.score != null && sc >= 1 && sc <= 5 && good.length) scores.push(sc);
      if (!reason && p.reason) reason = String(p.reason);
      if (!a5 && p.whatA5Needs) a5 = String(p.whatA5Needs);
    }
    const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
    const spread = scores.length > 1 ? Math.max(...scores) - Math.min(...scores) : 0;
    out.push({ id: sk.id, name: sk.name, score: avg == null ? null : Math.round(avg * 10) / 10, runs: scores,
      disagreement: spread > S.disagreementFlag, evidence: evidence.slice(0, 3), unverified: unverified.slice(0, 2), reason, whatA5Needs: a5 });
  }
  const counts = {};
  runs.forEach((r) => (Array.isArray(r.mustHaves) ? r.mustHaves : []).forEach((id) => (counts[id] = (counts[id] || 0) + 1)));
  let must = Object.keys(counts).filter((id) => counts[id] > runs.length / 2 && out.some((s) => s.id === id));
  if (!must.length) must = ((runs[0] && runs[0].mustHaves) || []).filter((id) => out.some((s) => s.id === id));
  must = must.slice(0, 3);

  const flagCounts = {}, flagQuote = {};
  runs.forEach((r) => {
    const seen = new Set();
    (Array.isArray(r.redFlags) ? r.redFlags : []).forEach((f) => {
      if (!f || !S.redFlags.includes(f.flag) || seen.has(f.flag) || !quoteVerified(f.quote, candWords)) return;
      seen.add(f.flag); flagCounts[f.flag] = (flagCounts[f.flag] || 0) + 1; flagQuote[f.flag] = flagQuote[f.flag] || f.quote;
    });
  });
  const redFlags = Object.keys(flagCounts).map((f) => ({ flag: f, quote: flagQuote[f], confirmed: flagCounts[f] > runs.length / 2 }));

  const comm = out.find((s) => s.id === S.communicationSkill.id);
  const others = out.filter((s) => s.id !== S.communicationSkill.id && s.score != null);
  const othersAvg = others.length ? others.reduce((a, s) => a + s.score, 0) / others.length : null;
  let total = null;
  if (othersAvg != null && comm && comm.score != null) total = S.communicationWeight * comm.score + (1 - S.communicationWeight) * othersAvg;
  else if (othersAvg != null) total = othersAvg;
  else if (comm && comm.score != null) total = comm.score;
  if (total != null) total = Math.round(total * 100) / 100;

  const V = S.verdict, Lb = S.verdictLabels;
  const mustScores = must.map((id) => out.find((s) => s.id === id)?.score ?? null);
  const confirmedFlag = redFlags.some((f) => f.confirmed);
  const standouts = out.filter((s) => s.score != null && s.score >= 4).length;
  let key, why;
  if (total == null) { key = "no"; why = "Not enough evidence to judge."; }
  else if (confirmedFlag) { key = "strongno"; why = "A red flag came up (see below)."; }
  else if (mustScores.some((x) => x != null && Math.round(x) <= 1)) { key = "strongno"; why = "A must-have skill scored 1."; }
  else if (mustScores.some((x) => x == null)) { key = "no"; why = "A must-have skill had no clear evidence."; }
  else if (mustScores.some((x) => Math.round(x) === 2)) { key = "no"; why = "A must-have skill scored 2."; }
  else if (total >= V.strongYesAverage && standouts >= V.strongYesStandouts) { key = "strongyes"; why = `All must-haves at 3 or more, average ${total.toFixed(2)}, ${standouts} standout skills.`; }
  else if (total >= V.yesAverage) { key = "yes"; why = `All must-haves at 3 or more and average ${total.toFixed(2)}.`; }
  else { key = "no"; why = `Average ${total.toFixed(2)} is below ${V.yesAverage}.`; }
  let level;
  if (key === "strongyes" || key === "yes") level = "Ready at this level";
  else if (sess.level !== "fresher" && !confirmedFlag && total != null && total >= V.oneLevelDownAverage) level = "Closer to ready one level below";
  else level = "More practice needed";
  return { skills: out, mustHaves: must, redFlags, total, verdictKey: key, verdict: Lb[key], verdictWhy: why, level };
}
