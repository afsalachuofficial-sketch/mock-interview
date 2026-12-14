/* Main app: sign-in, onboarding, settings, setup, history and reports. */
import { api, tz, track, reportError } from "./api.js";
import { $, esc, showMsg, showBusy, fillSelect } from "./ui.js";
import { DeviceCheck, browserProblems, isIOS, savedDevices } from "./devices.js";
import { pdfToText } from "./pdf.js";
import { CallSession } from "./call.js";
import { scoreSession, reportHTML, trendText, printReport, verdictClass } from "./report.js";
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
  showMsg($("global-msg"), "");
  window.scrollTo(0, 0);
  if (name === "home") renderHome();
  if (name === "settings") renderSettings();
  if (name === "setup") renderSetup();
}
function stopChecks() { activeChecks.forEach((c) => c.stop()); activeChecks = []; }
$("nav-home").onclick = () => go("home");
$("nav-settings").onclick = () => go("settings");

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
  if (step === "consent") $("c-camera").checked = !!ME.consent.camera;
  if (step === "profile") { familySelect($("p-family"), ME.profile.family); levelSelect($("p-level"), ME.profile.level); }
  if (step === "key") keyPanel($("onboard-key"), () => $("btn-key-next").classList.toggle("hidden", !ME.keys.length));
  if (step === "resume") resumePanel($("onboard-resume"));
  if (step === "devices") { const d = new DeviceCheck($("onboard-devices"), { camera: ME.consent.camera }); activeChecks.push(d); d.mount(); }
}
$("btn-consent").onclick = async () => {
  if (!$("c-age").checked || !$("c-privacy").checked) return showMsg($("consent-msg"), "Please tick the first two boxes to continue.", "err");
  try { await api("/api/me/consent", { method: "POST", body: { age: true, privacy: true, camera: $("c-camera").checked } }); await refreshMe(); showStep("profile"); }
  catch (e) { showMsg($("consent-msg"), e.message, "err"); }
};
$("btn-profile").onclick = async () => {
  try { await api("/api/me/profile", { method: "POST", body: { family: $("p-family").value, level: $("p-level").value } }); await refreshMe(); showStep("key"); }
  catch (e) { showMsg($("profile-msg"), e.message, "err"); }
};
$("btn-key-next").onclick = () => showStep("resume");
$("btn-resume-skip").onclick = () => showStep("devices");
$("btn-resume-next").onclick = () => showStep("devices");
$("btn-onboard-done").onclick = async () => { await finishOnboarding(); go("home"); };
$("btn-demo").onclick = async () => { await finishOnboarding(); startDemo(); };
async function finishOnboarding() { try { await api("/api/me/profile", { method: "POST", body: { onboarded: true } }); await refreshMe(); } catch { /* ignore */ } }

function familySelect(sel, value) { fillSelect(sel, Object.entries(C.roleFamilies).map(([k, v]) => [k, v.label]), value || "tech"); }
function levelSelect(sel, value) { fillSelect(sel, Object.entries(C.levels).map(([k, v]) => [k, v.label]), value || "fresher"); }

/* ---------- API key panel (used in onboarding and settings) ---------- */
const GUIDES = {
  gemini: `<div class="guide"><b>Get a free Gemini key (about 2 minutes)</b><ol>
    <li>Open <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noopener">Google AI Studio</a> and sign in with Google.</li>
    <li>Click <b>Create API key</b>. If asked, create a new project.</li>
    <li>Click the copy icon next to the key.</li>
    <li>Paste it below and press <b>Save and test</b>.</li></ol>
    <p class="hint">Free, no card needed. Works for the live voice call and the report. On the free plan, Google may use what you send to improve its products.</p></div>`,
  openai: `<div class="guide"><b>Use an OpenAI key (paid)</b><ol>
    <li>Open <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">OpenAI API keys</a> and sign in.</li>
    <li>Add credit under Billing if you haven't (a 15-minute call costs roughly a few US dollars at OpenAI's prices).</li>
    <li>Click <b>Create new secret key</b>, copy it, paste it below.</li></ol>
    <p class="hint">Works for the live voice call and the report. You pay OpenAI directly.</p></div>`,
  anthropic: `<div class="guide"><b>Use a Claude key (paid)</b><ol>
    <li>Open <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Anthropic Console</a> and sign in.</li>
    <li>Add credit under Billing, then click <b>Create Key</b>, copy it, paste it below.</li></ol>
    <p class="msg info">Claude can't hold a live voice call. With only a Claude key, calls run in <b>backup voice mode</b> (Chrome or Edge on a computer; the interviewer can't interrupt you). Claude is great for briefs and scoring alongside a Gemini or OpenAI key.</p></div>`,
};
function keyPanel(el, onChange) {
  let provider = "gemini";
  const draw = () => {
    const have = ME.keys.map((k) => `<div class="key-row"><div class="grow"><b>${esc(PROVIDER_LABEL[k.provider])}</b> · key ending ${esc(k.hint)}
        <div class="hint">${k.live ? "Live voice + reports" : "Reports and backup voice only"}</div></div>
        <button type="button" data-test="${esc(k.provider)}">Test key</button><button type="button" data-del="${esc(k.provider)}">Remove</button></div>`).join("");
    el.innerHTML = `${have ? `<div>${have}</div><h3>Add another key</h3>` : ""}
      <div class="tabs">${Object.keys(PROVIDER_LABEL).map((p) => `<button type="button" data-p="${p}" class="${p === provider ? "on" : ""}">${esc(PROVIDER_LABEL[p])}${p === "gemini" ? " (free)" : ""}</button>`).join("")}</div>
      ${GUIDES[provider]}
      <label for="key-input">Paste your ${esc(PROVIDER_LABEL[provider])} API key</label>
      <input type="password" id="key-input" autocomplete="off" spellcheck="false" placeholder="Paste key here">
      <div class="row-btns"><button type="button" class="primary" data-save>Save and test</button></div>
      <p class="hint">Your key is encrypted and stored on our server. It is never shown again and never sent to your browser.</p>
      <div data-msg></div>`;
    el.querySelectorAll("[data-p]").forEach((b) => (b.onclick = () => { provider = b.dataset.p; draw(); }));
    const msg = el.querySelector("[data-msg]");
    el.querySelector("[data-save]").onclick = async () => {
      const key = el.querySelector("#key-input").value.trim();
      if (!key) return showMsg(msg, "Paste your key first.", "err");
      showBusy(msg, "Checking your key with " + PROVIDER_LABEL[provider] + "…");
      try {
        const r = await api("/api/keys", { method: "POST", body: { provider, key } });
        await refreshMe(); draw();
        showMsg(el.querySelector("[data-msg]"), r.live ? "Key works. You're ready for live voice interviews." : provider === "anthropic" ? "Key works for briefs and scoring. Add a Gemini or OpenAI key for live voice." : "Key works, but your account can't use a live voice model. Calls will use backup voice mode.", r.live ? "ok" : "info");
        onChange && onChange();
      } catch (e) { showMsg(msg, e.message, "err"); }
    };
    el.querySelectorAll("[data-test]").forEach((b) => (b.onclick = async () => {
      showBusy(msg, "Testing…");
      try { const r = await api(`/api/keys/${b.dataset.test}/test`, { method: "POST", body: {} }); await refreshMe(); showMsg(msg, r.live ? "Key works, live voice available." : "Key works.", "ok"); }
      catch (e) { showMsg(msg, e.message, "err"); }
    }));
    el.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Press again to remove"; return; }
      try { await api(`/api/keys/${b.dataset.del}`, { method: "DELETE" }); await refreshMe(); draw(); onChange && onChange(); }
      catch (e) { showMsg(msg, e.message, "err"); }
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
      ${r ? `<div class="row-btns"><button type="button" data-view>Check what we read</button><button type="button" data-del>Delete resume</button></div><pre class="hidden" data-text></pre>` : ""}`;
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
    const v = el.querySelector("[data-view]");
    if (v) v.onclick = async () => {
      const pre = el.querySelector("[data-text]");
      if (pre.classList.contains("hidden")) { const { text } = await api("/api/resume"); pre.textContent = text; }
      pre.classList.toggle("hidden");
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
  $("btn-demo-home").onclick = () => startDemo();
  try { HISTORY = await api("/api/sessions"); } catch (e) { showMsg($("global-msg"), e.message, "err"); HISTORY = []; }
  const tb = $("history-table").querySelector("tbody");
  tb.innerHTML = "";
  $("history-empty").classList.toggle("hidden", HISTORY.length > 0);
  $("history-table").classList.toggle("hidden", HISTORY.length === 0);
  const statusText = { in_call: "Interrupted", scoring: "Not scored yet", scoring_failed: "Not scored" };
  for (const s of HISTORY) {
    const tr = document.createElement("tr");
    tr.className = "click";
    const key = Object.entries(C.scoring.verdictLabels).find(([, v]) => v === s.verdict)?.[0];
    tr.innerHTML = `<td>${esc(new Date(s.startedAt).toLocaleDateString())}</td><td>${esc(s.company || "-")}</td><td>${esc(roundLabel(C, s.family, s.round))}</td>
      <td>${s.total != null ? Number(s.total).toFixed(1) + " / 5" : "-"}</td><td><span class="pill ${verdictClass(key)}">${esc(s.verdict || statusText[s.status] || "-")}</span></td>`;
    tr.onclick = () => openReport(s.id);
    tb.appendChild(tr);
  }
  const stuck = HISTORY.find((s) => s.status === "in_call" || s.status === "scoring");
  $("resume-banner").innerHTML = stuck ? `<div class="msg info">Your interview with ${esc(stuck.company)} wasn't finished or scored. <button type="button" id="btn-finish-stuck">Score what was saved</button></div>` : "";
  if (stuck) $("btn-finish-stuck").onclick = () => openReport(stuck.id, true);
  if (!ME.keys.length) showMsg($("global-msg"), "Add an AI key in Settings to start practising.", "info");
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
    catch (e) { showMsg($("account-msg"), e.message, "err"); }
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
const setup = { round: "hm", length: null };
function renderSetup() {
  if (!ME.keys.length) { go("settings"); showMsg($("global-msg"), "Add an AI key first.", "err"); return; }
  setup.length = setup.length || C.defaultLength;
  familySelect($("q-family"), ME.profile.family); levelSelect($("q-level"), ME.profile.level);
  $("q-family").onchange = renderSegs;
  renderSegs();
  $("card-precall").classList.toggle("hidden", !$("brief").value.trim());
  if (!ME.resume) showMsg($("brief-msg"), "Tip: upload your resume in Settings so the interviewer can ask about it.", "info");
}
function renderSegs() {
  const fam = $("q-family").value;
  const rs = $("round-seg"); rs.innerHTML = "";
  const rounds = Object.keys(C.rounds).map((id) => [id, roundLabel(C, fam, id)]).concat([["full", "Full loop"]]);
  for (const [id, label] of rounds) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = setup.round === id ? "on" : "";
    b.onclick = () => { setup.round = id; renderSegs(); }; rs.appendChild(b);
  }
  const ls = $("length-seg"); ls.innerHTML = "";
  for (const m of C.lengths.filter((x) => x >= 10)) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = m + " min"; b.className = setup.length === m ? "on" : "";
    b.onclick = () => { setup.length = m; renderSegs(); }; ls.appendChild(b);
  }
}
$("btn-gen-brief").onclick = async () => {
  const company = $("q-company").value.trim(), jd = $("q-jd").value.trim();
  if (!company || jd.length < 50) return showMsg($("brief-msg"), "Add the company name and paste the full job description.", "err");
  const btn = $("btn-gen-brief"); btn.disabled = true;
  const t0 = Date.now();
  const tick = setInterval(() => showBusy($("brief-msg"), `Researching ${company} and preparing questions… ${Math.round((Date.now() - t0) / 1000)} s (usually under a minute)`), 1000);
  try {
    const r = await api("/api/brief", { method: "POST", body: { company, role: $("q-role").value.trim(), jd, family: $("q-family").value, level: $("q-level").value, round: setup.round, tz: tz() } });
    $("brief").value = (r.searched ? "" : "NOTE: web search wasn't available this time, so company details come from the AI's own knowledge and may be out of date. Check them.\n\n") + r.brief;
    $("brief").classList.remove("hidden");
    showMsg($("brief-msg"), "Ready. Read the brief below and fix anything wrong, then do the quick check.", "ok");
    showPrecall();
  } catch (e) { showMsg($("brief-msg"), e.message, "err"); }
  finally { clearInterval(tick); btn.disabled = false; btn.textContent = "Prepare again"; }
};
function showPrecall() {
  $("card-precall").classList.remove("hidden");
  stopChecks();
  const d = new DeviceCheck($("precall-devices"), { camera: ME.consent.camera }); activeChecks.push(d); d.mount();
  const live = ME.profile.liveProvider && ME.keys.some((k) => k.provider === ME.profile.liveProvider && k.live);
  $("start-note").textContent = live
    ? `Live voice with ${PROVIDER_LABEL[ME.profile.liveProvider]}. Your voice${ME.consent.camera ? " and camera pictures" : ""} go to ${PROVIDER_LABEL[ME.profile.liveProvider]} during the call. The transcript saves every few seconds.`
    : "No live voice key, so this call uses backup voice mode (Chrome or Edge on a computer; the interviewer can't interrupt). Add a Gemini key in Settings for live voice.";
  if (isIOS()) $("start-note").textContent += " On iPhone or iPad, keep the screen on and this tab open during the call.";
}
$("btn-start").onclick = async () => {
  if (!$("c-earphones").checked) return showMsg($("setup-msg"), "Please confirm the earphones box. Without earphones the interviewer can hear itself and get confused.", "err");
  const brief = $("brief").value.trim();
  if (brief.length < 50) return showMsg($("setup-msg"), "Prepare the interview brief first (step 3).", "err");
  $("btn-start").disabled = true;
  try {
    const info = await api("/api/sessions", { method: "POST", body: { company: $("q-company").value.trim(), role: $("q-role").value.trim(), family: $("q-family").value, level: $("q-level").value, round: setup.round, length: setup.length, brief } });
    showMsg($("setup-msg"), "");
    await runCall({ ...info, company: $("q-company").value.trim(), round: setup.round, length: setup.length, family: $("q-family").value });
  } catch (e) { showMsg($("setup-msg"), e.message, "err"); }
  finally { $("btn-start").disabled = false; }
};

/* ---------- demo: a short HR screen with a ready-made brief, no research needed ---------- */
async function startDemo() {
  if (!ME.keys.length) { go("settings"); showMsg($("global-msg"), "Add an AI key first, then try the demo.", "err"); return; }
  track("demo_started");
  const fam = C.roleFamilies[ME.profile.family || "general"] || C.roleFamilies.general;
  const brief = `COMPANY: Northwind Labs (a made-up company for practice)
ROLE: ${fam.label} role
INTERVIEWER: Ananya Rao, Talent Acquisition Lead
ABOUT THE COMPANY: Northwind Labs is a fictional, mid-sized company used for practice. Treat it as a growing business that hires across teams.
WHAT THE ROLE NEEDS: Clear communication, relevant skills for ${fam.label}, and a willingness to learn.
MUST-HAVES: Clear communication; motivation for the role; one solid example from their own experience
CANDIDATE FIT AND GAPS: Use the resume if there is one. Otherwise ask the candidate to describe their background.
QUESTION PLAN: 1. Tell me about yourself. 2. Why are you interested in this kind of role? 3. Tell me about something you worked on that you're proud of. What was your part? 4. Tell me about a time something went wrong and what you did. 5. Do you have any questions for me?
RED FLAGS TO PROBE: Vague answers with no example.`;
  try {
    const info = await api("/api/sessions", { method: "POST", body: { company: "Northwind Labs (demo)", role: fam.label, family: ME.profile.family || "general", level: ME.profile.level || "fresher", round: "hr", length: 5, brief } });
    await runCall({ ...info, company: "Northwind Labs (demo)", round: "hr", length: 5, family: ME.profile.family || "general" });
  } catch (e) { go("home"); showMsg($("global-msg"), e.message, "err"); }
}

async function runCall(info) {
  stopChecks();
  const sess = new CallSession({
    C, info: { ...info, provider: ME.profile.liveProvider || null, forceBackup: !ME.keys.some((k) => k.live) },
    cameraOn: !!ME.consent.camera, devices: savedDevices(),
    onEnded: (id) => openReport(id, true),
  });
  try { await sess.start(); }
  catch (e) { showMsg($("setup-msg"), e.message, "err"); showMsg($("global-msg"), e.message, "err"); }
}

/* =====================================================================
   Report
   ===================================================================== */
async function openReport(id, scoreNow) {
  go("report");
  $("report").innerHTML = "";
  showBusy($("report-msg"), "Loading…");
  try {
    CURRENT = await api(`/api/sessions/${id}`);
    if (scoreNow || CURRENT.status === "scoring") {
      await scoreSession(C, id, $("report-msg"));
      CURRENT = await api(`/api/sessions/${id}`);
    } else showMsg($("report-msg"), CURRENT.status === "scoring_failed" ? "This interview wasn't scored: " + (CURRENT.scoreError || "") + " Press Re-score." : "", "err");
    if (!HISTORY.length) { try { HISTORY = await api("/api/sessions"); } catch { /* ignore */ } }
    $("report").innerHTML = reportHTML(C, CURRENT, trendText(HISTORY, CURRENT));
  } catch (e) { showMsg($("report-msg"), e.message, "err"); }
}
$("btn-rescore").onclick = async () => { if (!CURRENT) return; track("rescored"); await openReport(CURRENT.id, true); };
$("btn-download").onclick = () => printReport();
$("btn-delete").onclick = async () => {
  const b = $("btn-delete");
  if (!CURRENT) return;
  if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Press again to delete"; setTimeout(() => { delete b.dataset.armed; b.textContent = "Delete"; }, 4000); return; }
  await api(`/api/sessions/${CURRENT.id}`, { method: "DELETE" });
  delete b.dataset.armed; b.textContent = "Delete"; CURRENT = null; go("home");
};

boot();
