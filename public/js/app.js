/* Main app: sign-in, onboarding, settings, setup, history and reports. */
import { api, apiStream, tz, track, reportError } from "./api.js";
import { $, esc, showMsg, showBusy, fillSelect } from "./ui.js";
import { DeviceCheck, browserProblems, isIOS, savedDevices } from "./devices.js";
import { pdfToText } from "./pdf.js";
import { CallSession, primeAudio } from "./call.js";
import { scoreSession, setScoringNotifier, isScoring, cancelScoring, reportHTML, trendText, printReport, verdictClass } from "./report.js";
import { roundLabel } from "./scoring.js";

let C = null;      // public config from the server
let ME = null;     // signed-in user state
let CURRENT = null;
let activeChecks = [];

const PROVIDER_LABEL = { gemini: "Google Gemini", openai: "OpenAI", anthropic: "Anthropic Claude" };

window.addEventListener("error", (e) => reportError("js", e.message));
window.addEventListener("unhandledrejection", (e) => reportError("promise", e.reason && e.reason.message));

/* =====================================================================
   Navigation
   ===================================================================== */
const SCREENS = ["signin", "onboard", "home", "settings", "setup", "report"];
function go(name) {
  stopChecks();
  for (const s of SCREENS) $("screen-" + s).classList.toggle("hidden", s !== name);
  $("loading").classList.add("hidden");
  $("nav").classList.toggle("hidden", !ME || name === "onboard" || name === "signin");
  $("nav-public").classList.toggle("hidden", name !== "signin");
  document.body.dataset.screen = name;
  for (const b of ["home", "settings"]) $("nav-" + b).removeAttribute("aria-current");
  $("nav-" + name)?.setAttribute("aria-current", "page");
  showMsg($("global-msg"), "");
  window.scrollTo(0, 0);
  if (name === "home") renderHome();
  if (name === "settings") renderSettings();
  if (name === "setup") renderSetup();
  if (name === "signin") playSample();
}
// Sample video on the landing card. It is played from a blob because Workers static files ignore
// Range requests, which Safari needs for video. With reduced motion only the poster shows.
function playSample() {
  const v = $("sample-video");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (v.autoplay) return void v.play().catch(() => {});
  v.autoplay = true;
  fetch("/media/candidate.mp4").then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => { v.src = URL.createObjectURL(b); }).catch(() => {});
}
function stopChecks() { activeChecks.forEach((c) => c.stop()); activeChecks = []; }
$("nav-home").onclick = () => go("home");
$("nav-settings").onclick = () => go("settings");
// Logo: go home in-app once signed in. Signed in but no consent yet: show the public landing page
// without saving anything (a reload or "Continue with Google" returns to onboarding). Signed out: plain link to "/".
document.querySelector(".brand").onclick = (e) => {
  if (!ME) return;
  e.preventDefault();
  go(ME.consent.age && ME.consent.privacy ? "home" : "signin");
};

async function refreshMe() { ME = await api("/api/me"); return ME; }

/* =====================================================================
   Boot
   ===================================================================== */
async function boot() {
  try { C = await api("/api/config"); }
  catch (e) { $("loading").innerHTML = `<div class="msg err">${esc(e.message)}</div>`; return; }
  document.querySelectorAll(".app-name").forEach((el) => (el.textContent = C.appName || "Mock Interview"));
  document.title = C.appName || "Mock Interview";
  if (C.supportEmail && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(C.supportEmail)) document.querySelectorAll("a.support-email").forEach((a) => (a.href = "mailto:" + C.supportEmail));

  const qs = new URLSearchParams(location.search);
  if (qs.get("signin_error")) {
    const map = { cancelled: "Sign-in was cancelled.", expired: "Sign-in took too long. Try again.", failed: "Google sign-in failed. Try again." };
    showMsg($("signin-msg"), map[qs.get("signin_error")] || "Sign-in failed. Try again.", "err");
    history.replaceState(null, "", "/");
  }
  try { await refreshMe(); }
  catch (e) {
    ME = null;
    if (e.status !== 401) showMsg($("signin-msg"), e.message, "err");
    const p = browserProblems();
    if (p.length) showMsg($("browser-msg"), p.join(" ") + " Use the latest Chrome, Edge or Safari.", "err");
    return go("signin");
  }
  if (!ME.consent.age || !ME.consent.privacy) return startOnboarding("consent");
  if (!ME.onboarded) return startOnboarding(ME.profile.family ? (ME.keys.length ? "resume" : "key") : "profile");
  go("home");
}

/* =====================================================================
   Onboarding
   ===================================================================== */
const STEPS = ["consent", "profile", "key", "resume", "devices"];
function startOnboarding(step) { track("onboarding_started"); go("onboard"); showStep(step); }
function showStep(step) {
  stopChecks();
  const idx = STEPS.indexOf(step);
  document.querySelectorAll("#onboard-steps li").forEach((li, i) => { li.classList.toggle("on", i === idx); li.classList.toggle("done", i < idx); });
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== step));
  window.scrollTo(0, 0);
  if (step === "consent") { $("c-privacy").checked = !!(ME.consent.age && ME.consent.privacy); $("c-camera").checked = !!ME.consent.camera; $("btn-consent").disabled = !$("c-privacy").checked; }
  if (step === "profile") { familySelect($("p-family"), ME.profile.family); levelSelect($("p-level"), ME.profile.level); }
  if (step === "key") keyPanel($("onboard-key"), () => $("btn-key-next").classList.toggle("hidden", !ME.keys.length));
  if (step === "resume") resumePanel($("onboard-resume"));
  if (step === "devices") { const d = new DeviceCheck($("onboard-devices"), { camera: ME.consent.camera }); activeChecks.push(d); d.mount(); }
}
$("c-privacy").onchange = () => { $("btn-consent").disabled = !$("c-privacy").checked; };
$("btn-consent").onclick = async () => {
  if (!$("c-privacy").checked) return showMsg($("consent-msg"), "Please tick the box to continue.", "err");
  // Came here via Back with nothing changed: don't save consent again.
  if (ME.consent.age && ME.consent.privacy && $("c-camera").checked === !!ME.consent.camera) return showStep("profile");
  try { await api("/api/me/consent", { method: "POST", body: { age: true, privacy: true, camera: $("c-camera").checked } }); await refreshMe(); showStep("profile"); }
  catch (e) { showMsg($("consent-msg"), e.message, "err"); }
};
$("btn-profile").onclick = async () => {
  if ($("p-family").value === ME.profile.family && $("p-level").value === ME.profile.level) return showStep("key");
  try { await api("/api/me/profile", { method: "POST", body: { family: $("p-family").value, level: $("p-level").value } }); await refreshMe(); showStep("key"); }
  catch (e) { showMsg($("profile-msg"), e.message, "err"); }
};
$("btn-key-next").onclick = () => showStep("resume");
document.querySelectorAll("[data-back]").forEach((b) => (b.onclick = () => showStep(STEPS[STEPS.indexOf(b.closest("[data-panel]").dataset.panel) - 1])));
$("btn-resume-skip").onclick = () => showStep("devices");
$("btn-resume-next").onclick = () => showStep("devices");
$("btn-onboard-done").onclick = async () => { await finishOnboarding(); go("home"); };
async function finishOnboarding() { try { await api("/api/me/profile", { method: "POST", body: { onboarded: true } }); await refreshMe(); } catch { /* ignore */ } }

function familySelect(sel, value) { fillSelect(sel, Object.entries(C.roleFamilies).map(([k, v]) => [k, v.label]), value || "tech"); }
function levelSelect(sel, value) { fillSelect(sel, Object.entries(C.levels).map(([k, v]) => [k, v.label]), value || "fresher"); }

/* ---------- API key panel (used in onboarding and settings) ---------- */
const PROVIDER_NOTE = { gemini: "Live voice · free tier", openai: "Live voice · paid", anthropic: "Backup voice · paid" };
const GUIDES = {
  gemini: `<details class="guide" open><summary>Get a free Gemini key (about 2 minutes)</summary><ol>
    <li>Open <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noopener">Google AI Studio</a> and sign in with Google.</li>
    <li>Click <b>Create API key</b>. If asked, create a new project.</li>
    <li>Click the copy icon next to the key.</li>
    <li>Paste it below and press <b>Save and test</b>.</li></ol>
    <p class="hint">Free, no card needed. Works for the live voice call and the report. On the free plan, Google may use what you send to improve its products.</p></details>`,
  openai: `<details class="guide" open><summary>Use an OpenAI key (paid)</summary><ol>
    <li>Open <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">OpenAI API keys</a> and sign in.</li>
    <li>Add credit under Billing if you haven't (a 15-minute call costs roughly a few US dollars at OpenAI's prices).</li>
    <li>Click <b>Create new secret key</b>, copy it, paste it below.</li></ol>
    <p class="hint">Works for the live voice call and the report. You pay OpenAI directly.</p></details>`,
  anthropic: `<details class="guide" open><summary>Use a Claude key (paid)</summary><ol>
    <li>Open <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Anthropic Console</a> and sign in.</li>
    <li>Add credit under Billing, then click <b>Create Key</b>, copy it, paste it below.</li></ol>
    <p class="msg info">Claude can't hold a live voice call. With only a Claude key, calls run in <b>backup voice mode</b> (Chrome or Edge on a computer; the interviewer can't interrupt you). Claude is great for briefs and scoring alongside a Gemini or OpenAI key.</p></details>`,
};
const KEY_NOTE = `<details class="keynote"><summary>New to this? What is an API key?</summary>
  <p><b>What it is.</b> It works like a password. It lets this app use an AI service, such as Google Gemini, so your interviewer can talk and listen.</p>
  <p><b>Why we ask.</b> The AI runs on your own account, so we don't charge you. Gemini has a free plan you can practise on.</p>
  <p><b>Is it safe?</b> We lock it (encrypt it) on our server and use it only to reach your AI service. It is never shown again, and you can remove it any time in Settings.</p></details>
  <p class="hint trust"><svg viewBox="0 0 48 48" aria-hidden="true"><rect x="10" y="22" width="28" height="20" rx="4"/><path d="M16 22 v-6 q0 -9 8 -9 q8 0 8 9 v6 M24 30 v5"/></svg>We never sell your details. Your key is stored encrypted.</p>`;
function keyPanel(el, onChange) {
  let provider = ""; // nothing picked until the user chooses
  let open = null; // "add", or the provider whose key is being replaced
  let note = null; // { provider, text, kind } shown on that key's card
  const draw = () => {
    const saved = ME.keys.map((k) => k.provider);
    const unsaved = Object.keys(PROVIDER_LABEL).filter((p) => !saved.includes(p));
    const adding = !saved.length || (open === "add" && unsaved.length > 0);
    if (adding && !unsaved.includes(provider)) provider = "";
    const target = adding ? provider : open;
    const cancel = saved.length ? `<button type="button" data-cancel>Cancel</button>` : "";
    const form = `<label for="key-input">Paste your ${adding ? "" : "new "}${esc(PROVIDER_LABEL[target])} API key</label>
      <div class="field-row"><input type="password" id="key-input" autocomplete="off" spellcheck="false" placeholder="Paste key here"><button type="button" data-show>Show</button></div>
      <div class="row-btns"><button type="button" class="primary" data-save>Save and test</button>${cancel}</div>
      <p class="hint">${adding ? "Your key is encrypted and stored on our server. It is never shown again and never sent to your browser." : "Your current key stays until the new one passes the test."}</p>
      <div data-form-msg></div>`;
    const cards = ME.keys.map((k) => `<div class="saved-key" data-key="${esc(k.provider)}">
        <div class="top"><b>${esc(PROVIDER_LABEL[k.provider])}</b><span class="pill v-yes">✓ Working</span></div>
        <div class="mask" aria-label="Key ending ${esc(k.hint)}">•••••••• ${esc(k.hint)}</div>
        <div class="hint">${k.live ? "Live voice and reports" : "Reports and backup voice only"}${k.verifiedAt ? ` · Last checked ${esc(new Date(k.verifiedAt).toLocaleDateString())}` : ""}</div>
        ${open === k.provider
          ? `<div class="edit">${form}</div>`
          : `<div class="row-btns"><button type="button" data-replace="${esc(k.provider)}">Replace key</button><button type="button" data-test="${esc(k.provider)}">Test key</button><button type="button" data-del="${esc(k.provider)}">Remove</button></div>`}
        <div data-msg></div></div>`).join("");
    const picker = `<label for="${el.id}-provider">AI provider</label>
      <select id="${el.id}-provider"><option value="" disabled${provider ? "" : " selected"}>Choose your API provider</option>${unsaved.map((p) => `<option value="${p}"${p === provider ? " selected" : ""}>${esc(PROVIDER_LABEL[p])} · ${PROVIDER_NOTE[p]}</option>`).join("")}</select>
      ${adding && provider ? (saved.length ? GUIDES[provider].replace(" open>", ">") : GUIDES[provider]) : ""}`;
    el.innerHTML = KEY_NOTE + cards + (adding ? picker + (provider ? form : `<div class="row-btns">${cancel}</div>`)
      : unsaved.length ? `<button type="button" class="add-key" data-add>+ Add another API key</button>` : "");
    const card = (p) => el.querySelector(`[data-key="${p}"] [data-msg]`);
    if (note && card(note.provider)) showMsg(card(note.provider), note.text, note.kind);
    const show = (next) => { open = next; note = null; provider = ""; draw(); };
    el.querySelectorAll("[data-replace]").forEach((b) => (b.onclick = () => { show(b.dataset.replace); el.querySelector("#key-input").focus(); }));
    if (el.querySelector("[data-add]")) el.querySelector("[data-add]").onclick = () => { show("add"); el.querySelector("select").focus(); };
    if (el.querySelector("[data-cancel]")) el.querySelector("[data-cancel]").onclick = () => show(null);
    const picking = el.querySelector("select");
    // Close the explanation as soon as the provider list is used. Safari may not focus on click, hence both.
    if (picking) picking.onfocus = picking.onmousedown = () => { el.querySelector(".keynote").open = false; };
    if (el.querySelector("select")) el.querySelector("select").onchange = (ev) => { provider = ev.target.value; draw(); el.querySelector("select").focus(); };
    if (el.querySelector("[data-save]")) {
      el.querySelector("[data-show]").onclick = (ev) => {
        const i = el.querySelector("#key-input"), hidden = i.type === "password";
        i.type = hidden ? "text" : "password";
        ev.target.textContent = hidden ? "Hide" : "Show";
      };
      const msg = el.querySelector("[data-form-msg]");
      el.querySelector("[data-save]").onclick = async () => {
        const key = el.querySelector("#key-input").value.trim();
        if (!key) return showMsg(msg, "Paste your key first.", "err");
        showBusy(msg, "Checking your key with " + PROVIDER_LABEL[target] + "…");
        try {
          const r = await api("/api/keys", { method: "POST", body: { provider: target, key } });
          await refreshMe();
          open = null;
          note = { provider: target, text: r.live ? "Key works. You're ready for live voice interviews." : target === "anthropic" ? "Key works for briefs and scoring. Add a Gemini or OpenAI key for live voice." : "Key works, but your account can't use a live voice model. Calls will use backup voice mode.", kind: r.live ? "ok" : "info" };
          draw();
          onChange && onChange();
        } catch (e) { showMsg(msg, e.message, "err"); }
      };
    }
    el.querySelectorAll("[data-test]").forEach((b) => (b.onclick = async () => {
      const p = b.dataset.test;
      showBusy(card(p), "Testing…");
      try {
        const r = await api(`/api/keys/${p}/test`, { method: "POST", body: {} });
        await refreshMe();
        note = { provider: p, text: r.live ? "Key works, live voice available." : "Key works.", kind: "ok" };
        draw();
      } catch (e) { showMsg(card(p), e.message, "err"); }
    }));
    el.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.classList.add("danger"); b.textContent = "Press again to remove"; return; }
      try { await api(`/api/keys/${b.dataset.del}`, { method: "DELETE" }); await refreshMe(); show(null); onChange && onChange(); }
      catch (e) { showMsg(card(b.dataset.del), e.message, "err"); }
    }));
  };
  draw();
  onChange && onChange();
}

/* ---------- resume panel ---------- */
function resumePanel(el) {
  const draw = () => {
    const r = ME.resume;
    el.innerHTML = `${r ? `<p class="msg ok">Saved: ${esc(r.fileName || "resume.pdf")} (${r.chars} characters read), ${esc(new Date(r.updatedAt).toLocaleDateString())}.</p>` : ""}
      <label for="resume-file">${r ? "Replace with a new PDF" : "Choose your resume (PDF)"}</label>
      <input type="file" id="resume-file" accept="application/pdf,.pdf">
      <div data-msg></div>
      ${r ? `<div class="row-btns"><button type="button" data-del>Delete resume</button></div>` : ""}`;
    const msg = el.querySelector("[data-msg]");
    el.querySelector("#resume-file").onchange = async (ev) => {
      const file = ev.target.files[0];
      showBusy(msg, "Reading your PDF…");
      try {
        const text = await pdfToText(file);
        await api("/api/resume", { method: "PUT", body: { fileName: file.name, text } });
        await refreshMe(); draw();
        showMsg(el.querySelector("[data-msg]"), "Resume saved. The interviewer will use it.", "ok");
      } catch (e) { showMsg(msg, e.message, "err"); }
    };
    const d = el.querySelector("[data-del]");
    if (d) d.onclick = async () => {
      if (d.dataset.armed !== "1") { d.dataset.armed = "1"; d.textContent = "Press again to delete"; return; }
      await api("/api/resume", { method: "DELETE" }); await refreshMe(); draw();
    };
  };
  draw();
}

/* =====================================================================
   Home
   ===================================================================== */
let HISTORY = [];
async function renderHome() {
  $("btn-new").onclick = () => go("setup");
  $("btn-quick").onclick = () => { QUICK = true; go("setup"); };
  try { HISTORY = await api("/api/sessions"); } catch (e) { showMsg($("global-msg"), e.message, "err"); HISTORY = []; }
  const list = $("history-list");
  list.innerHTML = "";
  $("history-empty").classList.toggle("hidden", HISTORY.length > 0);
  renderStats();
  const statusText = { in_call: "Interrupted", scoring: "Not scored yet", scoring_failed: "Not scored" };
  for (const s of HISTORY) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "irow";
    const key = Object.entries(C.scoring.verdictLabels).find(([, v]) => v === s.verdict)?.[0];
    const score = s.total != null ? " · " + Number(s.total).toFixed(1) + " / 5" : "";
    row.innerHTML = `<span><strong>${esc(s.company || "-")} · ${esc(s.drill ? "Quick drill: " + (C.drills[s.drill]?.label || "") : roundLabel(C, s.family, s.round))}</strong><small>${esc(new Date(s.startedAt).toLocaleDateString())}${s.callType ? " · " + esc(TYPE_LABEL[s.callType] || "") : ""}${score}</small></span><span class="pill ${verdictClass(key)}">${esc(s.verdict || statusText[s.status] || "-")}</span>`;
    row.onclick = () => openReport(s.id);
    list.appendChild(row);
  }
  // Scoring keeps running while the user browses; say so instead of calling it unfinished.
  const live = HISTORY.find((s) => isScoring(s.id));
  const stuck = HISTORY.find((s) => !isScoring(s.id) && (s.status === "in_call" || s.status === "scoring"));
  const b = $("resume-banner");
  if (live) {
    b.innerHTML = `<div class="msg info busy"><span class="spinner"></span>${live.total != null ? "Re-scoring" : "Scoring"} your interview with ${esc(live.company)}. You can keep browsing, we'll tell you when the report is ready.${live.total != null ? " Your earlier score stays until then." : ""} <button type="button" id="btn-finish-stuck">View progress</button> <button type="button" id="btn-stop-home">Stop scoring</button></div>`;
    $("btn-finish-stuck").onclick = () => openReport(live.id);
    $("btn-stop-home").onclick = (ev) => { ev.target.disabled = true; cancelScoring(live.id); };
  } else if (stuck) {
    const had = stuck.total != null;
    b.innerHTML = `<div class="msg info">${had ? `Re-scoring your interview with ${esc(stuck.company)} didn't finish. Your earlier score is kept.` : `Your interview with ${esc(stuck.company)} wasn't finished or scored.`} <button type="button" id="btn-finish-stuck">${had ? "Score again" : "Score what was saved"}</button></div>`;
    $("btn-finish-stuck").onclick = () => openReport(stuck.id, true);
  } else b.innerHTML = "";
  if (!ME.keys.length) showMsg($("global-msg"), "Add an API key in Settings to start practising.", "info");
}

function renderStats() {
  const scored = HISTORY.filter((s) => s.total != null);
  $("stats").classList.toggle("hidden", !HISTORY.length);
  const avg = scored.length ? (scored.reduce((a, s) => a + Number(s.total), 0) / scored.length).toFixed(1) : "-";
  // History is newest first; the bars read oldest to newest.
  const bars = scored.slice(0, 6).reverse().map((s, i) => { const h = Math.max(2, (Number(s.total) / 5) * 36); return `<rect x="${i * 17}" y="${36 - h}" width="13" height="${h}" rx="1.5"/>`; }).join("");
  $("stats").innerHTML = `<div class="stat">Interviews<strong>${HISTORY.length}</strong></div>
    <div class="stat">Average score<strong>${avg}<small> / 5</small></strong></div>
    <div class="stat">Recent scores${scored.length < 2 ? '<small class="spark-note">Score 2 interviews to see your trend</small>' : `<svg class="spark" viewBox="0 0 99 36" preserveAspectRatio="none" role="img" aria-label="Your last ${Math.min(6, scored.length)} scores">${bars}</svg>`}</div>`;
}

/* =====================================================================
   Settings
   ===================================================================== */
function renderSettings() {
  keyPanel($("settings-keys"), drawProviderSelects);
  resumePanel($("settings-resume"));
  familySelect($("s-family"), ME.profile.family); levelSelect($("s-level"), ME.profile.level);
  $("s-camera").checked = !!ME.consent.camera;
  const saveProfile = async (body) => {
    try { await api("/api/me/profile", { method: "POST", body }); await refreshMe(); showMsg($("profile-settings-msg"), "Saved.", "ok"); }
    catch (e) { showMsg($("profile-settings-msg"), e.message, "err"); }
  };
  $("s-family").onchange = () => saveProfile({ family: $("s-family").value });
  $("s-level").onchange = () => saveProfile({ level: $("s-level").value });
  $("s-camera").onchange = async () => {
    try { await api("/api/me/camera", { method: "POST", body: { camera: $("s-camera").checked } }); await refreshMe(); showMsg($("profile-settings-msg"), "Saved.", "ok"); renderDevicesSettings(); }
    catch (e) { showMsg($("profile-settings-msg"), e.message, "err"); }
  };
  renderDevicesSettings();
  $("account-line").textContent = `Signed in as ${ME.user.email}.`;
  $("btn-signout").onclick = async () => { await api("/api/auth/logout", { method: "POST", body: {} }); location.href = "/"; };
  const del = $("btn-delete-account");
  del.textContent = "Delete account and all data"; delete del.dataset.armed;
  del.onclick = async () => {
    if (del.dataset.armed !== "1") { del.dataset.armed = "1"; del.textContent = "Press again: this deletes everything and can't be undone"; return; }
    try { await api("/api/account", { method: "DELETE" }); localStorage.clear(); location.href = "/"; }
    catch (e) { showMsg($("account-danger-msg"), e.message, "err"); }
  };
}
function renderDevicesSettings() {
  stopChecks();
  const d = new DeviceCheck($("settings-devices"), { camera: ME.consent.camera }); activeChecks.push(d); d.mount();
}
function drawProviderSelects() {
  const live = ME.keys.filter((k) => k.live).map((k) => [k.provider, PROVIDER_LABEL[k.provider]]);
  const text = ME.keys.filter((k) => k.text).map((k) => [k.provider, PROVIDER_LABEL[k.provider]]);
  fillSelect($("s-live"), live.length ? live : [["", "None (backup voice mode)"]], ME.profile.liveProvider || "");
  fillSelect($("s-text"), text.length ? text : [["", "Add a key first"]], ME.profile.textProvider || "");
  const save = async (body) => {
    try { await api("/api/me/profile", { method: "POST", body }); await refreshMe(); showMsg($("providers-msg"), "Saved.", "ok"); }
    catch (e) { showMsg($("providers-msg"), e.message, "err"); }
  };
  $("s-live").onchange = () => $("s-live").value && save({ liveProvider: $("s-live").value });
  $("s-text").onchange = () => $("s-text").value && save({ textProvider: $("s-text").value });
}

/* =====================================================================
   Setup
   ===================================================================== */
const setup = { round: "hm", length: null, type: null, drill: null }; // type: "video" (camera on) or "voice" (no camera)
const TYPE_LABEL = { video: "Video interview", voice: "Voice only" };
let QUICK = false; // Quick drill card: open setup with 5 minutes and the main round preset
let PREFILL = null; // a past interview to copy into the setup form (Re-interview)
function renderSetup() {
  if (!ME.keys.length) { go("settings"); showMsg($("global-msg"), "Add an API key first.", "err"); return; }
  const p = PREFILL; PREFILL = null;
  if (p) {
    $("q-company").value = p.company || ""; $("q-role").value = p.role || ""; $("q-jd").value = p.jd || "";
    setup.round = p.round === "full" || C.rounds[p.round] ? p.round : setup.round;
    if (!p.drill && C.lengths.includes(p.length)) setup.length = p.length;
    $("brief").value = p.brief || "";
    $("brief").classList.toggle("hidden", !$("brief").value.trim());
  }
  setup.drill = QUICK ? "intro" : p?.drill || null; QUICK = false; // Quick drill: 5 minutes on one topic
  if (setup.drill) { setup.length = 5; setup.round = C.drills[setup.drill].round; }
  else if (setup.length === 5) setup.length = C.defaultLength;
  setup.length = setup.length || C.defaultLength;
  setup.type = TYPE_LABEL[p?.callType] ? p.callType : ME.consent.camera ? "video" : "voice";
  showMsg($("type-msg"), "");
  // Video needs the camera switch on. If it's off, fall back to voice and explain.
  if (setup.type === "video" && !ME.consent.camera) { setup.type = "voice"; askCamera(); }
  familySelect($("q-family"), p ? p.family : ME.profile.family); levelSelect($("q-level"), p ? p.level : ME.profile.level);
  $("q-family").onchange = renderSegs;
  renderSegs();
  $("card-precall").classList.toggle("hidden", !$("brief").value.trim());
  if (p && $("brief").value.trim()) {
    showMsg($("brief-msg"), "Copied from your last interview, same interviewer and questions plan. Press Prepare again for a fresh brief" + (p.jd ? "" : " (paste the job description first)") + ", or go straight to step 4.", "ok");
    showPrecall();
    return;
  }
  if (!ME.resume) showMsg($("brief-msg"), "Tip: upload your resume in Settings so the interviewer can ask about it.", "info");
}
function renderSegs() {
  const fam = $("q-family").value;
  const rs = $("round-seg"); rs.innerHTML = "";
  const drill = !!setup.drill; // Quick drill: pick a topic instead of round and length
  rs.previousElementSibling.textContent = drill ? "Quick drill topic (5 minutes)" : "Round";
  $("length-seg").previousElementSibling.classList.toggle("hidden", drill); $("length-seg").classList.toggle("hidden", drill);
  const rounds = drill ? [] : Object.keys(C.rounds).map((id) => [id, roundLabel(C, fam, id)]).concat([["full", "Full loop"]]);
  for (const [id, label] of rounds) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = setup.round === id ? "on" : "";
    b.onclick = () => { setup.round = id; renderSegs(); }; rs.appendChild(b);
  }
  if (drill) for (const [id, d] of Object.entries(C.drills)) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = d.label; b.className = setup.drill === id ? "on" : "";
    b.onclick = () => { setup.drill = id; setup.round = d.round; renderSegs(); }; rs.appendChild(b);
  }
  const ls = $("length-seg"); ls.innerHTML = "";
  for (const m of C.lengths.filter((x) => x >= 10)) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = m + " min"; b.className = setup.length === m ? "on" : "";
    b.onclick = () => { setup.length = m; renderSegs(); }; ls.appendChild(b);
  }
  const ts = $("type-seg"); ts.innerHTML = "";
  for (const [id, label] of Object.entries(TYPE_LABEL)) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = setup.type === id ? "on" : "";
    b.onclick = () => (id === "video" && !ME.consent.camera ? askCamera() : setType(id)); ts.appendChild(b);
  }
}
function setType(id) {
  if (setup.type === id) return;
  setup.type = id; showMsg($("type-msg"), ""); renderSegs();
  if (!$("card-precall").classList.contains("hidden")) showPrecall();
}
// Camera consent is off: explain what turning it on means before doing it.
function askCamera() {
  const el = $("type-msg");
  el.innerHTML = `<div class="msg info">Your camera is off in Settings, so this interview is voice only. A video interview sends camera pictures to Google Gemini during the call and keeps up to 6 small snapshots for 30 days for camera tips. <button type="button" id="btn-cam-on">Turn on camera and use video</button></div>`;
  $("btn-cam-on").onclick = async () => {
    try { await api("/api/me/camera", { method: "POST", body: { camera: true } }); await refreshMe(); setType("video"); }
    catch (e) { showMsg(el, e.message, "err"); }
  };
}
$("btn-gen-brief").onclick = async () => {
  const company = $("q-company").value.trim(), jd = $("q-jd").value.trim();
  if (!company || jd.length < 50) return showMsg($("brief-msg"), "Add the company name and paste the full job description.", "err");
  const btn = $("btn-gen-brief"); btn.disabled = true;
  const t0 = Date.now(), box = $("brief");
  const old = box.value, wasHidden = box.classList.contains("hidden");
  // No starting a call on a half-written brief.
  $("btn-start").disabled = true; box.readOnly = true;
  let text = "";
  const tick = setInterval(() => showBusy($("brief-msg"), `${text ? "Writing the brief" : "Preparing questions for " + company}… ${Math.round((Date.now() - t0) / 1000)} s`), 1000);
  try {
    await apiStream("/api/brief", { company, role: $("q-role").value.trim(), jd, family: $("q-family").value, level: $("q-level").value, round: setup.round, tz: tz() }, (e) => {
      text = e.reset ? "" : text + e.t;
      box.value = text;
      box.classList.remove("hidden");
      box.scrollTop = box.scrollHeight;
    });
    box.value = text.trim();
    box.scrollTop = 0;
    showMsg($("brief-msg"), "Ready. Company details come from the AI's own knowledge, so check them. Fix anything wrong, then do the quick check.", "ok");
    showPrecall();
  } catch (e) {
    box.value = old; box.classList.toggle("hidden", wasHidden);
    showMsg($("brief-msg"), e.message, "err");
  }
  finally { clearInterval(tick); btn.disabled = false; btn.textContent = "Prepare again"; $("btn-start").disabled = false; box.readOnly = false; }
};
function showPrecall() {
  $("card-precall").classList.remove("hidden");
  stopChecks();
  const video = setup.type === "video";
  const d = new DeviceCheck($("precall-devices"), { camera: video }); activeChecks.push(d); d.mount();
  const live = ME.profile.liveProvider && ME.keys.some((k) => k.provider === ME.profile.liveProvider && k.live);
  $("start-note").textContent = live
    ? `Live voice with ${PROVIDER_LABEL[ME.profile.liveProvider]}. ${video ? "Video interview. Your voice and camera pictures" : "Voice only, the camera stays off. Your voice"} go to ${PROVIDER_LABEL[ME.profile.liveProvider]} during the call. The transcript saves every few seconds.`
    : "No live voice key, so this call uses backup voice mode (Chrome or Edge on a computer; the interviewer can't interrupt). Add a Gemini key in Settings for live voice.";
  if (isIOS()) $("start-note").textContent += " On iPhone or iPad, keep the screen on and this tab open during the call.";
}
$("btn-start").onclick = async () => {
  if (!$("c-earphones").checked) return showMsg($("setup-msg"), "Please confirm the earphones box. Without earphones the interviewer can hear itself and get confused.", "err");
  const brief = $("brief").value.trim();
  if (brief.length < 50) return showMsg($("setup-msg"), "Prepare the interview brief first (step 3).", "err");
  primeAudio(); // must run inside the tap, before any await (iPhone Safari)
  $("btn-start").disabled = true;
  try {
    const info = await api("/api/sessions", { method: "POST", body: { company: $("q-company").value.trim(), role: $("q-role").value.trim(), family: $("q-family").value, level: $("q-level").value, round: setup.round, length: setup.length, drill: setup.drill, callType: setup.type, brief, jd: $("q-jd").value.trim() } });
    showMsg($("setup-msg"), "");
    await runCall({ ...info, company: $("q-company").value.trim(), round: setup.round, length: setup.length, family: $("q-family").value });
  } catch (e) { showMsg($("setup-msg"), e.message, "err"); }
  finally { $("btn-start").disabled = false; }
};

async function runCall(info) {
  stopChecks();
  const sess = new CallSession({
    C, info: { ...info, provider: ME.profile.liveProvider || null, forceBackup: !ME.keys.some((k) => k.live) },
    cameraOn: info.callType === "video" && !!ME.consent.camera, userName: ME.user.name, devices: savedDevices(),
    onEnded: (id) => openReport(id, true),
  });
  try { await sess.start(); }
  catch (e) { showMsg($("setup-msg"), e.message, "err"); showMsg($("global-msg"), e.message, "err"); }
}

/* =====================================================================
   Report
   ===================================================================== */
let REPORT_TOKEN = 0; // a newer openReport call makes an older, still-waiting one stop touching the screen
async function openReport(id, scoreNow) {
  const my = ++REPORT_TOKEN;
  const stale = () => my !== REPORT_TOKEN;
  go("report");
  $("report").innerHTML = "";
  showBusy($("report-msg"), "Loading…");
  try {
    const rec = await api(`/api/sessions/${id}`);
    if (stale()) return;
    CURRENT = rec;
    let done = null;
    if (scoreNow || CURRENT.status === "scoring" || isScoring(id)) {
      done = await scoreSession(C, id, $("report-msg"));
      if (stale()) return;
      CURRENT = await api(`/api/sessions/${id}`);
      if (stale()) return;
    }
    if (done?.cancelled && !CURRENT.result) { go("home"); renderHome(); return; }
    if (done) showMsg($("report-msg"), done.message, done.ok ? "ok" : done.cancelled ? "info" : "err");
    else showMsg($("report-msg"), CURRENT.status === "scoring_failed" ? "This interview wasn't scored: " + (CURRENT.scoreError || "") + " Press Re-score." : "", "err");
    if (!HISTORY.length) { try { HISTORY = await api("/api/sessions"); } catch { /* ignore */ } }
    if (stale()) return;
    $("report").innerHTML = reportHTML(C, CURRENT, trendText(HISTORY, CURRENT));
  } catch (e) { if (!stale()) showMsg($("report-msg"), e.message, "err"); }
}

// Told whenever a scoring run ends. If the user is already looking at that report, openReport shows it. Otherwise tell them here.
const BASE_TITLE = document.title;
document.addEventListener("visibilitychange", () => { if (!document.hidden) document.title = BASE_TITLE; });
setScoringNotifier(({ id, ok, cancelled, company }) => {
  if (!ME) return;
  const onReport = !$("screen-report").classList.contains("hidden") && REPORT_TOKEN && CURRENT && CURRENT.id === id;
  if (!$("screen-home").classList.contains("hidden")) renderHome();
  if (onReport || cancelled) return;
  if (document.hidden) document.title = (ok ? "Report ready" : "Scoring failed") + " - " + BASE_TITLE;
  const t = $("score-toast");
  t.innerHTML = `<div class="msg ${ok ? "ok" : "err"} toast sticky">${ok ? `Your report for ${esc(company)} is ready.` : `Scoring ${esc(company)} didn't finish.`} <button type="button" id="toast-open">${ok ? "View report" : "Open"}</button> <button type="button" id="toast-close" aria-label="Dismiss">Dismiss</button></div>`;
  $("toast-open").onclick = () => { t.innerHTML = ""; openReport(id); };
  $("toast-close").onclick = () => { t.innerHTML = ""; };
});
$("btn-rescore").onclick = async () => { if (!CURRENT) return; track("rescored"); await openReport(CURRENT.id, true); };
$("btn-download").onclick = () => printReport();
$("btn-reinterview").onclick = () => { if (!CURRENT) return; track("reinterview"); PREFILL = CURRENT; go("setup"); };
$("btn-delete").onclick = async () => {
  const b = $("btn-delete");
  if (!CURRENT) return;
  if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Press again to delete"; setTimeout(() => { delete b.dataset.armed; b.textContent = "Delete"; }, 4000); return; }
  await api(`/api/sessions/${CURRENT.id}`, { method: "DELETE" });
  delete b.dataset.armed; b.textContent = "Delete"; CURRENT = null; go("home");
};

boot();
