/* Report rendering and scoring flow. */
import { api, tz, track, reportError } from "./api.js";
import { esc, sleep, showBusy, showMsg, showScoring } from "./ui.js";
import { combineRuns, deliveryMetrics, roundLabel } from "./scoring.js";

const VCLASS = { strongyes: "v-strongyes", yes: "v-yes", no: "v-no", strongno: "v-strongno" };
export const verdictClass = (key) => VCLASS[key] || "";

const HB_KEY = "scoring-hb:"; // localStorage heartbeat written by the tab that is scoring
const CTRL = new Map(); // interview id -> AbortController for the running scoring
const SCORING = new Map(); // interview id -> running scoring promise. Lives as long as the page, so it survives in-app navigation.
let notifier = null;
/** App registers one function that is told when any scoring ends: fn({ id, ok, company, error }). */
export const setScoringNotifier = (fn) => { notifier = fn; };
export const isScoring = (id) => SCORING.has(id);
/** Stop a running scoring: aborts the AI requests; runScoring then frees the server claim and keeps any earlier score. */
export const cancelScoring = (id) => { CTRL.get(id)?.abort(); };
const LOCKED_BUTTONS = ["btn-rescore", "btn-reinterview", "btn-download", "btn-delete"];
const lockButtons = (on) => LOCKED_BUTTONS.forEach((b) => { const el = document.getElementById(b); if (el) el.disabled = on; });

/** Score a saved interview. Safe to call again (Re-score / resume after reload).
    A second call while one runs shows the progress banner and waits for the same run. Resolves to { ok, company, error }. */
export async function scoreSession(C, id, msgEl) {
  const running = SCORING.get(id);
  if (running) {
    const tick = showScoring(msgEl, () => cancelScoring(id));
    try { return await running; } finally { clearInterval(tick); }
  }
  const p = runScoring(C, id, msgEl).finally(() => SCORING.delete(id));
  SCORING.set(id, p);
  const res = await p;
  if (notifier) notifier({ id, ...res });
  return res;
}

async function runScoring(C, id, msgEl) {
  lockButtons(true);
  const ctrl = new AbortController();
  const signal = ctrl.signal;
  CTRL.set(id, ctrl);
  let rec, claimed = false, beat = 0;
  try {
    rec = await api(`/api/sessions/${id}`);
    // After a page reload the earlier scoring may still hold the claim for up to 270 s. Wait for it instead of failing.
    for (let tries = 0; ; tries++) {
      try { await api(`/api/sessions/${id}`, { method: "PATCH", signal, body: { status: "scoring", scoreError: null, ...(rec.endedAt ? {} : { ended: true }) } }); claimed = true; break; }
      catch (e) {
        if (signal.aborted || e.code !== "already_scoring" || tries >= 56) throw e;
        // A live scoring tab beats its heartbeat every 3 s. A reload or closed tab stops it, and nothing else would ever save that result,
        // so after about 10 s of silence the claim is orphaned: release it and score again at once instead of waiting out the 270 s lock.
        if (tries >= 2 && Date.now() - (Number(localStorage.getItem(HB_KEY + id)) || 0) > 12000) {
          try { await api(`/api/sessions/${id}`, { method: "PATCH", signal, body: { status: "scoring_failed" } }); } catch { /* retry the claim anyway */ }
          continue;
        }
        showBusy(msgEl, "This interview is already being scored. Checking again in a few seconds…");
        await sleep(5000);
      }
    }
    beat = setInterval(() => { try { localStorage.setItem(HB_KEY + id, String(Date.now())); } catch { /* storage blocked: takeover just waits for the lock */ } }, 3000);
    try { localStorage.setItem(HB_KEY + id, String(Date.now())); } catch { /* ignore */ }
    const delivery = deliveryMetrics(C, rec.transcript);
    // All scoring passes and the camera notes run at the same time: total wait is about one pass.
    const n = Math.max(1, C.scoring.runs);
    if (signal.aborted) throw new Error("stopped");
    const tick = showScoring(msgEl, () => cancelScoring(id));
    const passes = Array.from({ length: n }, () => api(`/api/sessions/${id}/score-run`, { method: "POST", signal, timeout: 270000, body: { tz: tz() } })); // client waits past the server's 240 s total cap
    // Voice-only interviews have no camera, so no camera notes.
    const camP = rec.callType === "voice" ? Promise.resolve(null) : api(`/api/sessions/${id}/camera`, { method: "POST", signal, body: {} }).catch(() => ({ notes: ["Camera tips aren't available this time."], setup: [] }));
    const settled = await Promise.allSettled(passes);
    const runs = [];
    let lastErr, model = "", provider = "";
    for (const x of settled) {
      if (x.status === "fulfilled") { runs.push(x.value.run); model = x.value.model; provider = x.value.provider; }
      else lastErr = lastErr || x.reason;
    }
    const camera = await camP;
    clearInterval(tick);
    if (signal.aborted) throw new Error("stopped");
    if (!runs.length) throw lastErr || new Error("Scoring failed.");
    const base = runs[0];
    const arr = (x) => (Array.isArray(x) ? x.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).slice(0, 20) : []);
    const result = Object.assign(combineRuns(C, rec, runs, rec.transcript), {
      answers: (Array.isArray(base.answers) ? base.answers : []).slice(0, 40),
      patterns: arr(base.patterns), struggledFollowups: arr(base.struggledFollowups), topFixes: arr(base.topFixes).slice(0, 3),
      summary: typeof base.summary === "string" ? base.summary : "", runsUsed: runs.length, model, provider,
    });
    await api(`/api/sessions/${id}`, { method: "PATCH", body: { status: "scored", result, delivery, camera } });
    return { ok: true, company: rec.company, message: rec.mode === "backup" ? "Report ready. This interview ran in backup voice mode." : "Report ready." };
  } catch (e) {
    if (signal.aborted) {
      // Stopped by the candidate. Free the server claim (only if we hold it) so Re-score works at once; an earlier score stays.
      if (claimed) { try { await api(`/api/sessions/${id}`, { method: "PATCH", body: rec?.result ? { status: "scored", scoreError: null } : { status: "scoring_failed", scoreError: "Scoring was stopped." } }); } catch { /* the claim expires on its own after 90 s */ } }
      return { ok: false, cancelled: true, company: rec?.company || "", message: rec?.result ? "Scoring stopped. Your earlier score is kept." : "Scoring stopped. Your transcript is saved. Press Re-score when you're ready." };
    }
    // If another scoring still holds the claim, leave its status alone.
    if (e.code !== "already_scoring") { try { await api(`/api/sessions/${id}`, { method: "PATCH", body: { status: "scoring_failed", scoreError: e.message } }); } catch { /* ignore */ } }
    reportError("scoring", e.code || e.message);
    return { ok: false, company: rec?.company || "", error: e.message, message: `Couldn't score this interview: ${e.message} Your transcript is saved. Press Re-score to try again.` };
  } finally {
    CTRL.delete(id);
    if (beat) { clearInterval(beat); try { localStorage.removeItem(HB_KEY + id); } catch { /* ignore */ } }
    lockButtons(false);
  }
}

export function reportHTML(C, rec, trend) {
  const r = rec.result;
  const date = new Date(rec.startedAt).toLocaleString();
  const mins = rec.endedAt ? Math.max(1, Math.round((rec.endedAt - rec.startedAt) / 60000)) : rec.length;
  const sc = (x) => (x == null ? "Not enough evidence" : Number(x).toFixed(1));
  const level = C.levels[rec.level]?.label || "";
  const fam = C.roleFamilies[rec.family]?.label || "";
  let h = `<div class="card"><h2>${esc(rec.company)} · ${esc(rec.drill ? "Quick drill: " + (C.drills[rec.drill]?.label || "") : roundLabel(C, rec.family, rec.round))}</h2>
    <div class="hint">${esc(date)} · ${mins} min · ${esc(fam)} · ${esc(level)} · interviewer: ${esc(rec.interviewer)}${rec.callType === "voice" ? " · voice only" : rec.callType === "video" ? " · video" : ""}${rec.mode === "backup" ? " · backup voice mode" : ""}</div>`;
  if (r) {
    const pct = (x) => Math.max(0, Math.min(100, (Number(x) / 5) * 100));
    h += `<div class="verdict-box">
      <div class="ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle class="bg" cx="60" cy="60" r="52"/>${r.total ? `<circle class="fg" cx="60" cy="60" r="52" pathLength="100" stroke-dasharray="${pct(r.total)} 100"/>` : ""}</svg>
        <div class="big">${r.total != null ? r.total.toFixed(2) : "-"}<span class="unit">out of 5</span></div></div>
      <div><div class="hint">Result</div><span class="pill verdict-pill ${verdictClass(r.verdictKey)}">${esc(r.verdict)}</span>
        <div class="hint">Readiness</div><b>${esc(r.level)}</b></div>
      <div class="bars">${r.skills.filter((x) => x.score != null).map((x) => `<div>${esc(x.name)} · ${sc(x.score)}<svg class="bar-svg" aria-hidden="true"><rect width="${pct(x.score)}%" height="10" rx="5"/></svg></div>`).join("")}</div></div>
      <p><b>Why:</b> ${esc(r.verdictWhy)} ${esc(r.summary)}</p>`;
    if (r.redFlags && r.redFlags.length) h += `<p><b>Things an interviewer would worry about:</b></p><ul class="tight">${r.redFlags.map((f) => `<li>${f.confirmed ? "" : "(possible) "}${esc(f.flag)}: <span class="quote">"${esc(f.quote)}"</span></li>`).join("")}</ul>`;
    h += `<p class="disclaimer">Practice feedback from AI (${esc(r.model || "")}, ${r.runsUsed} scoring pass(es) averaged). Every score needs a quote that really appears in your transcript. This is not a hiring decision and is not linked to ${esc(rec.company)}. AI can be wrong, and speech-to-text can mis-hear words.</p></div>`;

    h += `<div class="card topfix"><h2>Top 3 things to fix</h2><ol>${r.topFixes.map((f) => `<li>${esc(f)}</li>`).join("")}</ol><p>${esc(trend)}</p></div>`;

    h += `<div class="card"><h2>Skills</h2><div class="table-wrap"><table><thead><tr><th>Skill</th><th>Score</th><th>Evidence</th><th>What a 5 would include</th></tr></thead><tbody>`;
    for (const s of r.skills) {
      h += `<tr><td>${esc(s.name)}${r.mustHaves.includes(s.id) ? ' <span class="pill">must-have</span>' : ""}${s.disagreement ? ' <span class="unverified">scoring passes disagreed: ' + esc(s.runs.join(", ")) + "</span>" : ""}</td>
        <td class="score-chip">${sc(s.score)}</td>
        <td>${s.evidence.map((q) => `<div class="quote">"${esc(q)}"</div>`).join("") || (s.unverified.length ? '<span class="unverified">Quotes could not be found in the transcript</span>' : "-")}${s.reason ? `<div class="hint">${esc(s.reason)}</div>` : ""}</td>
        <td>${esc(s.whatA5Needs || "")}</td></tr>`;
    }
    h += `</tbody></table></div></div>`;
    h += `<div class="card"><h2>Answer by answer</h2>`;
    for (const a of r.answers) {
      h += `<details><summary>${esc(a.question || "Answer")} · ${a.score == null ? "n/a" : esc(a.score)}</summary><p>${esc(a.verdict || "")}</p>
        <p><b>A stronger answer:</b></p><ul class="tight">${String(a.strongerOutline || "").split("|").map((x) => x.trim()).filter(Boolean).map((x) => `<li>${esc(x)}</li>`).join("")}</ul></details>`;
    }
    h += `</div>`;
    h += `<div class="card"><h2>Patterns</h2><ul class="tight">${r.patterns.map((p) => `<li>${esc(p)}</li>`).join("") || "<li>None noted</li>"}</ul></div>`;
    h += `<div class="card"><h2>Follow-up questions to practise</h2><ul class="tight">${r.struggledFollowups.map((p) => `<li>${esc(p)}</li>`).join("") || "<li>None noted</li>"}</ul></div>`;
  }
  if (rec.delivery || rec.camera) {
    h += `<div class="card"><h2>${rec.camera ? "Voice and camera" : "Voice"} <span class="hint">· advice only, not scored</span></h2>`;
    if (rec.delivery) h += `<h3>Voice</h3><ul class="tight">${rec.delivery.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul><p class="hint">${esc(rec.delivery.note)}</p>`;
    if (rec.camera) h += `<h3>Camera</h3><ul class="tight">${(rec.camera.notes || []).concat(rec.camera.setup || []).map((n) => `<li>${esc(n)}</li>`).join("")}</ul>`;
    h += `</div>`;
  }
  h += `<div class="card transcript"><h2>Transcript</h2><p class="hint">Made by speech-to-text, so some words may be wrong.</p>${rec.transcript.map((t) => `<p><span class="who">${t.role === "interviewer" ? esc(rec.interviewer) : "You"}:</span> ${esc(t.text)}</p>`).join("") || "<p class='hint'>Empty.</p>"}</div>`;
  return h;
}

export function trendText(list, rec) {
  const prev = list.filter((s) => s.id !== rec.id && s.total != null && s.startedAt < rec.startedAt).slice(0, 5);
  if (!prev.length || rec.result?.total == null) return "This is your first scored interview, so there's no trend yet.";
  const avg = prev.reduce((a, s) => a + s.total, 0) / prev.length;
  const d = rec.result.total - avg;
  return `This interview: ${rec.result.total.toFixed(2)}. Your previous ${prev.length} averaged ${avg.toFixed(2)} (${d >= 0 ? "+" : ""}${d.toFixed(2)}).`;
}

export function printReport() {
  document.querySelectorAll("#report details").forEach((d) => (d.open = true));
  track("report_downloaded");
  window.print();
}
