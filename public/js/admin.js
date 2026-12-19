// Owner-only stats page. The API answers 404 to anyone who is not ADMIN_EMAIL.
import { funnelSteps } from "/js/funnel.js";
const msg = document.getElementById("msg");
const COLS = [["day", "Day"], ["visitors", "Visitors"], ["views", "Page views"], ["signinClicks", "Sign-in clicks"], ["signups", "Sign-ups"], ["activeUsers", "Signed-in users"], ["started", "Started"], ["newUsers", "New"], ["returningUsers", "Returning"], ["completed", "Done"], ["scored", "Scored"]];

function cell(tag, text) { const el = document.createElement(tag); el.textContent = text; return el; }

async function load() {
  const res = await fetch("/api/admin/stats", { credentials: "same-origin", headers: { Accept: "application/json" } });
  if (res.status === 401) {
    msg.textContent = "";
    const a = document.createElement("a");
    a.href = "/api/auth/google/start"; a.textContent = "Sign in with Google to see the stats";
    msg.append(a);
    return;
  }
  if (!res.ok) { msg.textContent = "Not available."; return; }
  const { days, totals } = await res.json();
  msg.textContent = "Last 30 days, newest first.";

  const cards = document.getElementById("totals");
  for (const [label, value] of [["Visitors today", totals.visitorsToday], ["Users", totals.users], ["Users with a key", totals.usersWithKey], ["Interviews", totals.interviews], ["Scored", totals.interviewsScored]]) {
    const d = document.createElement("div");
    d.className = "stat-card";
    d.append(cell("b", String(value)), cell("span", label));
    cards.append(d);
  }

  const funnel = document.getElementById("funnel");
  for (const st of funnelSteps(days)) {
    const d = document.createElement("div");
    d.className = "stat-card";
    d.append(cell("b", String(st.count)), cell("span", st.label), cell("span", st.lost === null ? "" : `${st.lost}% lost from the step before`));
    funnel.append(d);
  }

  const table = document.getElementById("table");
  const head = table.createTHead().insertRow();
  for (const [, label] of COLS) head.append(cell("th", label));
  const bodyEl = table.createTBody();
  for (const d of days) {
    const tr = bodyEl.insertRow();
    for (const [k] of COLS) tr.append(cell("td", String(d[k])));
  }
  for (const el of document.querySelectorAll("main .hidden")) el.classList.remove("hidden");
}
load().catch(() => { msg.textContent = "Could not load stats."; });
