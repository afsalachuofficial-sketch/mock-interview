export const $ = (id) => document.getElementById(id);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fmtTime = (sec) => { sec = Math.max(0, Math.round(sec)); return String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0"); };
export const showMsg = (el, text, kind = "info") => { if (el) el.innerHTML = text ? `<div class="msg ${kind}${text === "Saved." ? " toast" : ""}">${esc(text)}</div>` : ""; };
export const showBusy = (el, text) => { if (el) el.innerHTML = `<div class="msg info busy"><span class="spinner"></span>${esc(text)}</div>`; };
export function fillSelect(sel, entries, value) {
  sel.innerHTML = entries.map(([k, v]) => `<option value="${esc(k)}"${k === value ? " selected" : ""}>${esc(v)}</option>`).join("");
}
// Step-by-step scoring banner. Stages are timed, not real progress; the bar stops at 94% until scoring ends.
const SCORING_STEPS = ["Reading your answers", "Checking how clear you sounded", "Matching answers to the role", "Writing your feedback"];
export function showScoring(el, onStop) {
  if (!el) return 0;
  el.innerHTML = `<div class="msg info scoring"><div class="sc-head"><b>Scoring your interview</b><span class="sc-time"></span></div><div class="sc-bar"><i></i></div><ul class="sc-steps">${SCORING_STEPS.map((t) => `<li><span class="sc-dot"></span>${esc(t)}</li>`).join("")}</ul>${onStop ? `<button type="button" class="sc-stop" id="btn-stop-scoring">Stop scoring</button>` : ""}</div>`;
  if (onStop) el.querySelector(".sc-stop").onclick = (ev) => { ev.target.disabled = true; ev.target.textContent = "Stopping…"; onStop(); };
  const t0 = Date.now(), lis = [...el.querySelectorAll(".sc-steps li")], bar = el.querySelector(".sc-bar i"), time = el.querySelector(".sc-time");
  const paint = () => {
    const e = (Date.now() - t0) / 1000, now = Math.min(SCORING_STEPS.length - 1, Math.floor(e / 8));
    lis.forEach((li, i) => { li.className = i < now ? "done" : i === now ? "now" : ""; });
    bar.style.width = Math.min(94, 100 * (1 - Math.exp(-e / 18))) + "%";
    time.textContent = Math.round(e) + " s";
  };
  paint();
  return setInterval(paint, 500);
}
