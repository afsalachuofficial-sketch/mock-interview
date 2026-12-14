export const $ = (id) => document.getElementById(id);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fmtTime = (sec) => { sec = Math.max(0, Math.round(sec)); return String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0"); };
export const showMsg = (el, text, kind = "info") => { if (el) el.innerHTML = text ? `<div class="msg ${kind}${text === "Saved." ? " toast" : ""}">${esc(text)}</div>` : ""; };
export const showBusy = (el, text) => { if (el) el.innerHTML = `<div class="msg info busy"><span class="spinner"></span>${esc(text)}</div>`; };
export function fillSelect(sel, entries, value) {
  sel.innerHTML = entries.map(([k, v]) => `<option value="${esc(k)}"${k === value ? " selected" : ""}>${esc(v)}</option>`).join("");
}
