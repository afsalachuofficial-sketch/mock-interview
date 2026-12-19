/* Mock Interview API (Cloudflare Worker). Static files are served from public/. */
import { loadConfig, publicConfig, roundLabel } from "./config.js";
import { encryptSecret, decryptSecret, makeSessionCookie, clearSessionCookie, readSession, verifyGoogleIdToken, randomId } from "./security.js";
import { FriendlyError, PROVIDERS, pickModels, generate, streamBrief, geminiLiveToken, openaiRealtimeSecret } from "./providers.js";
import { briefPrompt, interviewerSystemPrompt, interviewerGender, scoringPrompt, cameraPrompt, BACKUP_SUFFIX } from "./prompts.js";

const MAX_BODY = 512 * 1024;
const MAX_TRANSCRIPT = 300 * 1024;
const MAX_USER_STORAGE = 25 * 1024 * 1024; // per account, all interviews together
export const now = () => Date.now();

/* ---------- response helpers ---------- */
const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...SEC_HEADERS, ...extra } });
}
export function fail(code, message, status = 400) { return json({ error: { code, message } }, status); }

async function body(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) throw new FriendlyError("too_large", "That upload is too large.", 413);
  const text = await request.text();
  if (text.length > MAX_BODY) throw new FriendlyError("too_large", "That upload is too large.", 413);
  try { return text ? JSON.parse(text) : {}; } catch { throw new FriendlyError("bad_json", "Bad request."); }
}
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

/* Friendly errors that mean "the AI side failed" (not "the user did something wrong"). They are logged so the failure rate can be measured. */
const PROVIDER_CODES = new Set(["quota_daily", "quota_billing", "quota_minute", "timeout", "provider_down", "provider_error", "network", "empty", "key_invalid", "model_missing", "no_model", "token_failed"]);
export async function logFriendly(env, uid, where, e, startedAt, fallbackProvider) {
  if (!(e instanceof FriendlyError) || !PROVIDER_CODES.has(e.code)) return;
  const msg = `${e.code} ${where} ${e.provider || fallbackProvider || "-"} ${e.model || "-"} ${Date.now() - startedAt}ms`;
  console.log("friendly_error", msg);
  try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (?, 'friendly', ?, ?)").bind(uid || null, msg.slice(0, 500), now()).run(); } catch { /* never block */ }
}

/* ---------- rate limits (per user, fixed window) ---------- */
export async function rateLimit(env, userId, bucket, max, windowSec) {
  const t = now(), start = t - (t % (windowSec * 1000));
  const row = await env.DB.prepare(
    `INSERT INTO rate (user_id, bucket, window_start, count) VALUES (?1, ?2, ?3, 1)
     ON CONFLICT(user_id, bucket) DO UPDATE SET
       count = CASE WHEN window_start = ?3 THEN count + 1 ELSE 1 END,
       window_start = ?3
     RETURNING count`
  ).bind(userId, bucket, start).first();
  if (row && row.count > max) throw new FriendlyError("rate_limited", "You're doing that too often. Wait a little and try again.", 429);
}

/* ---------- data access ---------- */
export async function getUser(env, id) {
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}
function profileOf(user) { try { return JSON.parse(user.profile_json || "{}"); } catch { return {}; } }

async function getKey(env, userId, provider) {
  const row = await env.DB.prepare("SELECT * FROM api_keys WHERE user_id = ? AND provider = ?").bind(userId, provider).first();
  if (!row) throw new FriendlyError("no_key", `Add your ${provider === "gemini" ? "Gemini" : provider === "openai" ? "OpenAI" : "Claude"} API key in Settings first.`, 400);
  let key;
  try { key = await decryptSecret(env, row.ciphertext, row.iv, `${userId}:${provider}`); }
  catch { throw new FriendlyError("key_unreadable", "Your saved key can't be read any more. Please add it again in Settings.", 400); }
  let models = null;
  try { models = JSON.parse(row.models_json || "null"); } catch { /* ignore */ }
  return { key, models };
}
async function keyWithModels(env, cfg, userId, provider) {
  const k = await getKey(env, userId, provider);
  // Re-pick when the config's model lists change (models are cached per key when it is saved).
  const sig = JSON.stringify(cfg.models[provider] || {});
  if (!k.models || !k.models.text?.length || k.models.sig !== sig) {
    k.models = { ...(await pickModels(cfg, provider, k.key)), sig };
    await env.DB.prepare("UPDATE api_keys SET models_json = ? WHERE user_id = ? AND provider = ?").bind(JSON.stringify(k.models), userId, provider).run();
  }
  return k;
}
async function resumeText(env, userId) {
  const r = await env.DB.prepare("SELECT text FROM resumes WHERE user_id = ?").bind(userId).first();
  return r ? r.text : "";
}
async function getSession(env, userId, id) {
  const s = await env.DB.prepare("SELECT * FROM sessions WHERE id = ? AND user_id = ?").bind(id, userId).first();
  if (!s) throw new FriendlyError("not_found", "That interview wasn't found.", 404);
  return s;
}
function textProvider(user, profile) { return profile.textProvider || "gemini"; }

async function logEvent(env, userId, name, detail) {
  try { await env.DB.prepare("INSERT INTO events (user_id, name, detail, created_at) VALUES (?, ?, ?, ?)").bind(userId || null, name.slice(0, 40), detail ? String(detail).slice(0, 200) : null, now()).run(); } catch { /* never block */ }
}

/* ---------- visit counting (no cookies, no stored IP) ---------- */
const istDay = (t) => new Date(t + 330 * 60e3).toISOString().slice(0, 10);
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|curl|wget|python|headless|monitor/i;
async function countVisit(request, url, env) {
  try {
    // Only real page loads: browsers mark them Sec-Fetch-Dest: document. Skips assets, scripts and most bots.
    if (request.method !== "GET" || request.headers.get("Sec-Fetch-Dest") !== "document") return;
    if (url.pathname.startsWith("/admin")) return;
    const ua = request.headers.get("User-Agent") || "";
    if (!ua || BOT_UA.test(ua)) return;
    // Headers are easy to fake, so cap counted visits per IP. Stops a script from filling the free database quota.
    const ip = request.headers.get("CF-Connecting-IP") || "";
    if (env.VISIT_LIMITER && !(await env.VISIT_LIMITER.limit({ key: ip || "none" })).success) return;
    const day = istDay(now());
    const data = new TextEncoder().encode(`${env.SESSION_SECRET}|${day}|${request.headers.get("CF-Connecting-IP") || ""}|${ua}`);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    const vid = Array.from(hash.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT INTO visits (day, vid, hits) VALUES (?, ?, 1) ON CONFLICT(day, vid) DO UPDATE SET hits = hits + 1").bind(day, vid).run();
  } catch { /* never block a page */ }
}

function parseJSONLoose(text) {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) { try { return JSON.parse(m[1]); } catch { /* fall through */ } }
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new FriendlyError("bad_ai_json", "The AI's answer came back in the wrong format. Try again.", 502);
}

/* =====================================================================
   Routes
   ===================================================================== */
const routes = [];
export const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp("^" + pattern.replace(/:(\w+)/g, "(?<$1>[A-Za-z0-9_-]+)") + "$"), handler, auth: opts.auth !== false });

/* ---------- public ---------- */
route("GET", "/api/config", async ({ cfg, env }) => json({ ...publicConfig(cfg), appName: env.APP_NAME, supportEmail: env.SUPPORT_EMAIL, grievanceOfficer: env.GRIEVANCE_OFFICER || "" }), { auth: false });

/* Google sign-in: OAuth 2.0 code flow with PKCE. No Google script runs on our pages. */
async function sha256b64url(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
route("GET", "/api/auth/google/start", async ({ env, url, secure, request }) => {
  // Count clicks on "Sign in with Google" for the /admin funnel. Not from the stats page itself; capped per IP like visits.
  const fromAdmin = /\/admin/.test(request.headers.get("Referer") || "");
  if (!fromAdmin && (!env.VISIT_LIMITER || (await env.VISIT_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "none" })).success)) await logEvent(env, null, "signin_click");
  const state = randomId(), verifier = randomId() + randomId() + randomId();
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: url.origin + "/api/auth/google/callback", response_type: "code",
    scope: "openid email profile", state, code_challenge: await sha256b64url(verifier), code_challenge_method: "S256", prompt: "select_account",
  });
  const h = new Headers({ Location: "https://accounts.google.com/o/oauth2/v2/auth?" + q, ...SEC_HEADERS });
  h.append("Set-Cookie", `mi_oauth=${state}.${verifier}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`);
  return new Response(null, { status: 302, headers: h });
}, { auth: false });

route("GET", "/api/auth/google/callback", async ({ env, url, request, secure }) => {
  const back = (err) => {
    const h = new Headers({ Location: "/" + (err ? "?signin_error=" + encodeURIComponent(err) : ""), ...SEC_HEADERS });
    h.append("Set-Cookie", `mi_oauth=; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
    return h;
  };
  const m = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)mi_oauth=([^;]+)/);
  const [state, verifier] = m ? m[1].split(".") : [];
  if (!state || url.searchParams.get("state") !== state || !url.searchParams.get("code")) {
    return new Response(null, { status: 302, headers: back(url.searchParams.get("error") === "access_denied" ? "cancelled" : "expired") });
  }
  // Any failure from here (Google unreachable, bad code, bad token) sends the user back with a message, never a 500 page.
  let g;
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: url.searchParams.get("code"), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET || "",
        redirect_uri: url.origin + "/api/auth/google/callback", grant_type: "authorization_code", code_verifier: verifier }),
    });
    if (!r.ok) throw new Error("token exchange " + r.status);
    g = await verifyGoogleIdToken(env, (await r.json()).id_token);
  } catch (e) {
    console.error("oauth_failed", e && e.message);
    try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (NULL, 'oauth', ?, ?)").bind(String(e && e.message).slice(0, 300), now()).run(); } catch { /* never block */ }
    return new Response(null, { status: 302, headers: back("failed") });
  }
  const existing = await getUser(env, g.sub);
  if (existing) await env.DB.prepare("UPDATE users SET email = ?, name = ?, last_seen_at = ? WHERE id = ?").bind(g.email, g.name, now(), g.sub).run();
  else {
    await env.DB.prepare("INSERT INTO users (id, email, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").bind(g.sub, g.email, g.name, now(), now()).run();
    await logEvent(env, g.sub, "signup");
  }
  await logEvent(env, g.sub, "login");
  const h = back(null);
  const ep = await env.DB.prepare("SELECT session_epoch FROM users WHERE id = ?").bind(g.sub).first();
  h.append("Set-Cookie", await makeSessionCookie(env, g.sub, ep ? ep.session_epoch : 0, secure));
  return new Response(null, { status: 302, headers: h });
}, { auth: false });

/* Sign out everywhere: bumping the epoch invalidates every cookie issued before. */
route("POST", "/api/auth/logout", async ({ env, request, secure }) => {
  const s = await readSession(env, request);
  if (s) await env.DB.prepare("UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ?").bind(s.uid).run();
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(secure) });
}, { auth: false });

/* ---------- account ---------- */
route("GET", "/api/me", async ({ env, uid, cfg }) => {
  const u = await getUser(env, uid);
  if (!u) throw new FriendlyError("signed_out", "Please sign in again.", 401);
  const keys = (await env.DB.prepare("SELECT provider, hint, verified_at, models_json FROM api_keys WHERE user_id = ?").bind(uid).all()).results || [];
  const resume = await env.DB.prepare("SELECT file_name, updated_at, length(text) AS chars FROM resumes WHERE user_id = ?").bind(uid).first();
  if (!u.last_seen_at || u.last_seen_at < now() - 3600e3) await env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(now(), uid).run();
  return json({
    user: { email: u.email, name: u.name, createdAt: u.created_at },
    consent: { age: !!u.age_confirmed_at, privacy: u.consent_version === cfg.legal.consentVersion, camera: !!u.camera_consent },
    onboarded: !!u.onboarded_at,
    profile: profileOf(u),
    keys: keys.map((k) => {
      let m = {}; try { m = JSON.parse(k.models_json || "{}"); } catch { /* ignore */ }
      return { provider: k.provider, hint: k.hint, verified: !!k.verified_at, verifiedAt: k.verified_at, live: !!m.live, text: !!(m.text && m.text.length) };
    }),
    resume: resume ? { fileName: resume.file_name, updatedAt: resume.updated_at, chars: resume.chars } : null,
  });
});

route("POST", "/api/me/consent", async ({ env, uid, request, cfg }) => {
  const b = await body(request);
  if (b.age !== true || b.privacy !== true) throw new FriendlyError("consent_required", "Please confirm you are 18 or older and accept the privacy notice to continue.");
  await env.DB.prepare("UPDATE users SET age_confirmed_at = ?, consent_at = ?, consent_version = ?, camera_consent = ? WHERE id = ?")
    .bind(now(), now(), cfg.legal.consentVersion, b.camera === true ? 1 : 0, uid).run();
  await logEvent(env, uid, "consent", b.camera === true ? "camera_on" : "camera_off");
  return json({ ok: true });
});

route("POST", "/api/me/camera", async ({ env, uid, request }) => {
  const b = await body(request);
  await env.DB.prepare("UPDATE users SET camera_consent = ? WHERE id = ?").bind(b.camera === true ? 1 : 0, uid).run();
  return json({ ok: true });
});

route("POST", "/api/me/profile", async ({ env, uid, request, cfg }) => {
  const b = await body(request);
  const u = await getUser(env, uid);
  const p = profileOf(u);
  if (b.family && cfg.roleFamilies[b.family]) p.family = b.family;
  if (b.level && cfg.levels[b.level]) p.level = b.level;
  if (PROVIDERS.includes(b.textProvider)) p.textProvider = b.textProvider;
  if (["gemini", "openai"].includes(b.liveProvider)) p.liveProvider = b.liveProvider;
  if (b.onboarded === true) await env.DB.prepare("UPDATE users SET onboarded_at = COALESCE(onboarded_at, ?) WHERE id = ?").bind(now(), uid).run();
  await env.DB.prepare("UPDATE users SET profile_json = ? WHERE id = ?").bind(JSON.stringify(p), uid).run();
  return json({ ok: true, profile: p });
});

route("GET", "/api/export", async ({ env, uid }) => {
  const u = await getUser(env, uid);
  const sessions = (await env.DB.prepare("SELECT * FROM sessions WHERE user_id = ? ORDER BY started_at DESC").bind(uid).all()).results || [];
  const resume = await env.DB.prepare("SELECT file_name, text, updated_at FROM resumes WHERE user_id = ?").bind(uid).first();
  const keys = (await env.DB.prepare("SELECT provider, hint, created_at FROM api_keys WHERE user_id = ?").bind(uid).all()).results || [];
  const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const out = {
    exportedAt: new Date().toISOString(),
    account: { email: u.email, name: u.name, createdAt: u.created_at, consentAt: u.consent_at, consentVersion: u.consent_version, cameraConsent: !!u.camera_consent, profile: profileOf(u) },
    apiKeys: keys.map((k) => ({ provider: k.provider, endsWith: k.hint, addedAt: k.created_at })),
    resume,
    interviews: sessions.map((s) => ({ ...s, transcript_json: undefined, events_json: undefined, result_json: undefined, delivery_json: undefined, camera_json: undefined,
      transcript: parse(s.transcript_json), result: parse(s.result_json), delivery: parse(s.delivery_json), camera: parse(s.camera_json) })),
  };
  return new Response(JSON.stringify(out, null, 2), { headers: { "Content-Type": "application/json", "Content-Disposition": "attachment; filename=\"my-interview-data.json\"", ...SEC_HEADERS } });
});

route("DELETE", "/api/account", async ({ env, uid, secure }) => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM snapshots WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM resumes WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM api_keys WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM rate WHERE user_id = ?").bind(uid),
    env.DB.prepare("UPDATE events SET user_id = NULL WHERE user_id = ?").bind(uid),
    env.DB.prepare("UPDATE errors SET user_id = NULL WHERE user_id = ?").bind(uid),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(uid),
  ]);
  await logEvent(env, null, "account_deleted");
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie(secure) });
});

/* ---------- API keys ---------- */
route("POST", "/api/keys", async ({ env, uid, request, cfg }) => {
  const b = await body(request);
  const provider = b.provider, key = str(b.key, 400).trim();
  if (!PROVIDERS.includes(provider)) throw new FriendlyError("bad_provider", "Pick a provider.");
  if (key.length < 20 || /\s/.test(key)) throw new FriendlyError("key_format", "That doesn't look like an API key. Copy it again, without spaces.");
  await rateLimit(env, uid, "keytest", 20, 3600);
  await logEvent(env, uid, "key_added", provider);
  const models = await pickModels(cfg, provider, key);
  if (!models.text.length) throw new FriendlyError("no_model", "This key works, but it can't use any AI model this app needs.");
  const { ciphertext, iv } = await encryptSecret(env, key, `${uid}:${provider}`);
  await env.DB.prepare(`INSERT INTO api_keys (user_id, provider, ciphertext, iv, hint, verified_at, models_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, hint = excluded.hint, verified_at = excluded.verified_at, models_json = excluded.models_json`)
    .bind(uid, provider, ciphertext, iv, key.slice(-4), now(), JSON.stringify(models), now()).run();
  // Sensible defaults: first live-capable key becomes the live provider, first key the text provider.
  const u = await getUser(env, uid); const p = profileOf(u);
  if (!p.textProvider) p.textProvider = provider;
  if (!p.liveProvider && models.live) p.liveProvider = provider;
  await env.DB.prepare("UPDATE users SET profile_json = ? WHERE id = ?").bind(JSON.stringify(p), uid).run();
  await logEvent(env, uid, "key_ok", provider);
  return json({ ok: true, provider, live: !!models.live, text: models.text.length > 0 });
});

route("POST", "/api/keys/:provider/test", async ({ env, uid, params, cfg }) => {
  if (!PROVIDERS.includes(params.provider)) throw new FriendlyError("bad_provider", "Unknown provider.");
  await rateLimit(env, uid, "keytest", 20, 3600);
  const { key } = await getKey(env, uid, params.provider);
  const models = await pickModels(cfg, params.provider, key);
  await env.DB.prepare("UPDATE api_keys SET verified_at = ?, models_json = ? WHERE user_id = ? AND provider = ?").bind(now(), JSON.stringify(models), uid, params.provider).run();
  return json({ ok: true, live: !!models.live, text: models.text.length > 0 });
});

route("DELETE", "/api/keys/:provider", async ({ env, uid, params }) => {
  await env.DB.prepare("DELETE FROM api_keys WHERE user_id = ? AND provider = ?").bind(uid, params.provider).run();
  const u = await getUser(env, uid); const p = profileOf(u);
  if (p.textProvider === params.provider) delete p.textProvider;
  if (p.liveProvider === params.provider) delete p.liveProvider;
  await env.DB.prepare("UPDATE users SET profile_json = ? WHERE id = ?").bind(JSON.stringify(p), uid).run();
  return json({ ok: true });
});

/* ---------- resume (text extracted from the PDF in the browser) ---------- */
route("PUT", "/api/resume", async ({ env, uid, request }) => {
  await rateLimit(env, uid, "resume", 30, 3600);
  const b = await body(request);
  const text = str(b.text, 30000).replace(/\u0000/g, "").trim();
  if (text.length < 100) throw new FriendlyError("resume_empty", "We couldn't read enough text from that PDF. If it's a scanned image, export it again as a text PDF from Word or Google Docs.");
  await env.DB.prepare(`INSERT INTO resumes (user_id, file_name, text, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET file_name = excluded.file_name, text = excluded.text, updated_at = excluded.updated_at`)
    .bind(uid, str(b.fileName, 200), text, now()).run();
  await logEvent(env, uid, "resume_uploaded");
  return json({ ok: true, chars: text.length });
});
route("DELETE", "/api/resume", async ({ env, uid }) => {
  await env.DB.prepare("DELETE FROM resumes WHERE user_id = ?").bind(uid).run();
  return json({ ok: true });
});

/* ---------- brief (quick mode: company + JD) ---------- */
route("POST", "/api/brief", async ({ env, ctx, uid, request, cfg }) => {
  const b = await body(request);
  const company = str(b.company, 200).trim(), jd = str(b.jd, 15000).trim();
  if (!company || jd.length < 50) throw new FriendlyError("brief_input", "Add the company name and paste the full job description.");
  await rateLimit(env, uid, "ai", cfg.limits.aiCallsPerHour, 3600);
  const u = await getUser(env, uid); const p = profileOf(u);
  const provider = textProvider(u, p);
  const { key, models } = await keyWithModels(env, cfg, uid, provider);
  const prompt = briefPrompt(cfg, { company, role: str(b.role, 200), jd, family: b.family, level: b.level, round: b.round || "hm", resume: await resumeText(env, uid), tz: str(b.tz, 60) });
  // No web search: the AI's own knowledge is much faster, and the brief tells the user to check company facts.
  // The brief is streamed as one JSON object per line, so it shows on screen while it is written.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter(), enc = new TextEncoder();
  const send = (o) => { writer.write(enc.encode(JSON.stringify(o) + "\n")).catch(() => {}); };
  const t0 = Date.now();
  // Per-model timing and error codes (no content) when a brief fails, needs another model or is slow.
  const trace = async (attempts) => {
    try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (?, 'brief_trace', ?, ?)").bind(uid, (attempts || []).join(" | ").slice(0, 500), now()).run(); } catch { /* never block */ }
  };
  ctx.waitUntil((async () => {
    try {
      const out = await streamBrief(cfg, provider, key, models, { prompt, temperature: 0.3 }, send);
      const ms = Date.now() - t0;
      await logEvent(env, uid, "brief_ok", `${out.model} first ${out.firstMs}ms total ${ms}ms`);
      if ((out.attempts || []).length > 1 || ms > 30000) await trace(out.attempts);
      send({ done: true });
    } catch (e) {
      if (!(e instanceof FriendlyError)) console.error("brief_error", e && e.stack);
      await trace(e.attempts || [String(e && e.message)]);
      await logFriendly(env, uid, "/api/brief", e, t0, provider);
      send({ error: e instanceof FriendlyError ? { code: e.code, message: e.message } : { code: "server_error", message: "Something went wrong on our side. Try again in a moment." } });
    } finally { writer.close().catch(() => {}); }
  })());
  return new Response(readable, { headers: { ...SEC_HEADERS, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform" } });
});

/* ---------- sessions ---------- */
route("POST", "/api/sessions", async ({ env, uid, request, cfg }) => {
  const b = await body(request);
  const u = await getUser(env, uid);
  if (u.consent_version !== cfg.legal.consentVersion || !u.age_confirmed_at) throw new FriendlyError("consent_required", "Please accept the privacy notice first.", 403);
  await rateLimit(env, uid, "sessions", cfg.limits.sessionsPerDay, 86400);
  const used = await env.DB.prepare("SELECT COALESCE(SUM(length(transcript_json) + COALESCE(length(result_json), 0) + COALESCE(length(brief), 0) + COALESCE(length(jd), 0)), 0) AS n FROM sessions WHERE user_id = ?").bind(uid).first();
  if (used.n > MAX_USER_STORAGE) throw new FriendlyError("storage_full", "Your account is full. Delete some old interviews in Home, then try again.", 413);
  const drill = cfg.drills[b.drill] ? b.drill : null; // Quick drill: fixed round and 5 minutes
  const round = drill ? cfg.drills[drill].round : b.round === "full" || cfg.rounds[b.round] ? b.round : "hm";
  const family = cfg.roleFamilies[b.family] ? b.family : "general";
  const level = cfg.levels[b.level] ? b.level : "junior";
  const length = drill ? 5 : cfg.lengths.includes(Number(b.length)) ? Number(b.length) : cfg.defaultLength;
  const brief = str(b.brief, 20000).trim();
  if (brief.length < 50) throw new FriendlyError("brief_missing", "Create the brief first.");
  const field = (name) => { const m = new RegExp("^[ \\t]*" + name + "[ \\t]*:[ \\t]*(.+)$", "im").exec(brief); return m ? m[1].trim().slice(0, 200) : ""; };
  const interviewer = (field("INTERVIEWER").split(/[,(]/)[0] || "Interviewer").trim().slice(0, 60);
  // Video needs camera consent; anything else is voice only.
  const callType = b.callType === "video" && u.camera_consent ? "video" : "voice";
  const id = randomId("s_");
  await env.DB.prepare(`INSERT INTO sessions (id, user_id, status, company, role, role_family, level, round, length_min, provider, mode, brief, jd, interviewer, call_type, drill, started_at, updated_at)
    VALUES (?, ?, 'in_call', ?, ?, ?, ?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, uid, str(b.company, 200) || field("COMPANY") || "Company", str(b.role, 200) || field("ROLE"), family, level, round, length, ["gemini", "openai"].includes(b.provider) ? b.provider : null, brief, str(b.jd, 15000).trim() || null, interviewer, callType, drill, now(), now()).run();
  await logEvent(env, uid, "call_started", `${family}/${level}/${round}/${length}`);
  return json({ id, interviewer, callType, gender: interviewerGender(brief), roundLabel: drill ? "Quick drill: " + cfg.drills[drill].label : roundLabel(cfg, family, round) });
});

route("GET", "/api/sessions", async ({ env, uid }) => {
  const rows = (await env.DB.prepare("SELECT id, status, company, role, role_family, level, round, length_min, call_type, drill, started_at, result_json FROM sessions WHERE user_id = ? ORDER BY started_at DESC LIMIT 100").bind(uid).all()).results || [];
  return json(rows.map((r) => {
    let total = null, verdict = null;
    try { const res = JSON.parse(r.result_json || "null"); if (res) { total = res.total; verdict = res.verdict; } } catch { /* ignore */ }
    return { id: r.id, status: r.status, company: r.company, role: r.role, family: r.role_family, level: r.level, round: r.round, length: r.length_min, callType: r.call_type, drill: r.drill, startedAt: r.started_at, total, verdict };
  }));
});

function sessionOut(s) {
  const parse = (x, d) => { try { return JSON.parse(x) ?? d; } catch { return d; } };
  return {
    id: s.id, status: s.status, company: s.company, role: s.role, family: s.role_family, level: s.level, round: s.round, length: s.length_min, drill: s.drill,
    provider: s.provider, mode: s.mode, callType: s.call_type, brief: s.brief, jd: s.jd || "", interviewer: s.interviewer, startedAt: s.started_at, endedAt: s.ended_at, updatedAt: s.updated_at,
    transcript: parse(s.transcript_json, []), events: parse(s.events_json, []), result: parse(s.result_json, null),
    delivery: parse(s.delivery_json, null), camera: parse(s.camera_json, null), scoreError: s.score_error,
  };
}

route("GET", "/api/sessions/:id", async ({ env, uid, params }) => {
  const s = await getSession(env, uid, params.id);
  const snaps = (await env.DB.prepare("SELECT data_url FROM snapshots WHERE session_id = ? AND user_id = ? ORDER BY id").bind(params.id, uid).all()).results || [];
  return json({ ...sessionOut(s), snapshots: snaps.map((x) => x.data_url) });
});

const STATUSES = ["in_call", "scoring", "scored", "scoring_failed"];
const SCORING_LOCK_MS = 270000; // a scoring claim holds this long; after that a stuck one can be retried
route("PATCH", "/api/sessions/:id", async ({ env, uid, params, request }) => {
  const s = await getSession(env, uid, params.id);
  const b = await body(request);
  // Only one scoring at a time per interview. The claim is one atomic statement, so two fast clicks (or two tabs) cannot both win.
  if (b.status === "scoring") {
    const claim = await env.DB.prepare("UPDATE sessions SET status = 'scoring', updated_at = ?1 WHERE id = ?2 AND user_id = ?3 AND NOT (status = 'scoring' AND updated_at > ?4)")
      .bind(now(), params.id, uid, now() - SCORING_LOCK_MS).run();
    if (!claim.meta.changes) throw new FriendlyError("already_scoring", "This interview is already being scored. Please wait.", 409);
  }
  const sets = [], vals = [];
  const put = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  if (Array.isArray(b.transcript)) {
    let turns = b.transcript.slice(0, 2000).map((t) => ({ role: t && t.role === "interviewer" ? "interviewer" : "candidate", text: str(t && t.text, 20000), start: Number(t && t.start) || 0, end: Number(t && t.end) || 0 }));
    // Append mode: the browser sends only the turns from index `transcriptFrom` on (the last saved turn can still have grown, so it is sent again).
    // Turns before that index stay as stored. A gap (from beyond what is stored) is refused, so the browser resends everything and no turn is lost.
    if (b.transcriptFrom !== undefined) {
      const from = Number(b.transcriptFrom);
      let have; try { have = JSON.parse(s.transcript_json || "[]"); } catch { have = []; }
      if (!Number.isInteger(from) || from < 0 || from > have.length) throw new FriendlyError("transcript_gap", "Transcript out of step. Resending.", 409);
      turns = have.slice(0, from).concat(turns).slice(0, 2000);
    }
    const tx = JSON.stringify(turns);
    if (tx.length > MAX_TRANSCRIPT) throw new FriendlyError("too_large", "This interview is too long to save.", 413);
    put("transcript_json", tx);
  }
  if (Array.isArray(b.events)) put("events_json", JSON.stringify(b.events.slice(-300).map((e) => ({ t: Number(e.t) || 0, e: str(e.e, 300) }))));
  if (STATUSES.includes(b.status)) put("status", b.status);
  if (["live", "backup"].includes(b.mode)) put("mode", b.mode);
  if (b.ended === true && !s.ended_at) put("ended_at", now());
  const capped = (v, max) => { const j = JSON.stringify(v); if (j.length > max) throw new FriendlyError("too_large", "The report is too large to save.", 413); return j; };
  if (b.result !== undefined) put("result_json", b.result === null ? null : capped(b.result, 150000));
  if (b.delivery !== undefined) put("delivery_json", capped(b.delivery, 20000));
  if (b.camera !== undefined) put("camera_json", capped(b.camera, 20000));
  if (b.scoreError !== undefined) put("score_error", b.scoreError ? str(b.scoreError, 500) : null);
  put("updated_at", now());
  await env.DB.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`).bind(...vals, params.id, uid).run();
  if (b.status === "scored" && b.result !== undefined) await logEvent(env, uid, "scored");
  if (b.ended === true) await logEvent(env, uid, "call_completed");
  return json({ ok: true });
});

route("DELETE", "/api/sessions/:id", async ({ env, uid, params }) => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM snapshots WHERE session_id = ? AND user_id = ?").bind(params.id, uid),
    env.DB.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?").bind(params.id, uid),
  ]);
  return json({ ok: true });
});

route("POST", "/api/sessions/:id/snapshot", async ({ env, uid, params, request, cfg }) => {
  const u = await getUser(env, uid);
  if (!u.camera_consent) throw new FriendlyError("camera_off", "Camera is off in your settings.", 403);
  const s = await getSession(env, uid, params.id);
  if (s.call_type === "voice") throw new FriendlyError("voice_only", "This is a voice-only interview.", 403);
  const b = await body(request);
  const d = typeof b.dataUrl === "string" ? b.dataUrl : "";
  if (d.length > 80000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d)) throw new FriendlyError("bad_image", "Bad image.");
  // Insert only while under the cap, in one statement (safe against parallel requests).
  const r = await env.DB.prepare(`INSERT INTO snapshots (session_id, user_id, data_url, created_at)
    SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM snapshots WHERE session_id = ?1) < ?5`).bind(params.id, uid, d, now(), cfg.call.reportSnapshots).run();
  return json({ ok: true, skipped: !r.meta.changes });
});

/* Live call: build the interviewer prompt and a short-lived provider token. */
route("POST", "/api/sessions/:id/live", async ({ env, uid, params, request, cfg }) => {
  const s = await getSession(env, uid, params.id);
  const b = await body(request);
  await rateLimit(env, uid, "token", cfg.limits.tokensPerHour, 3600);
  const u = await getUser(env, uid); const p = profileOf(u);
  const provider = ["gemini", "openai"].includes(b.provider) ? b.provider : p.liveProvider;
  const system = interviewerSystemPrompt(cfg, s, await resumeText(env, uid), str(b.tz, 60));
  const gender = interviewerGender(s.brief);
  if (!provider) return json({ provider: null, system, gender });
  const { key, models } = await keyWithModels(env, cfg, uid, provider);
  if (!models.live) return json({ provider: null, system, reason: "no_live_model" });
  await env.DB.prepare("UPDATE sessions SET provider = ? WHERE id = ?").bind(provider, s.id).run();
  if (provider === "gemini") {
    const setup = { systemInstruction: { parts: [{ text: system }] }, generationConfig: { responseModalities: ["AUDIO"] } };
    let t;
    try { t = await geminiLiveToken(key, models.live, s.length_min, setup); }
    catch (e) {
      try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (?, ?, ?, ?)").bind(uid, "live_token", `${models.live}: ${e.code} ${e.detail || ""}`.slice(0, 500), now()).run(); } catch { /* never block */ }
      if (e.detail) e.message = `Google refused live voice (${e.detail.replace(/\s+/g, " ").slice(0, 120)})`;
      throw e;
    }
    if (!t.locked) {
      // Google rejected the locked config, so this token only locks the model. Never silent: logged for the owner.
      console.log("gemini_token_unlocked", models.live, t.firstError || "");
      try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (?, ?, ?, ?)").bind(uid, "live_token_unlocked", `${models.live}: ${t.firstError || "config rejected"}`.slice(0, 500), now()).run(); } catch { /* never block */ }
    }
    return json({ provider, model: models.live, token: t.token, expiresAt: t.expiresAt, system, gender, voiceName: cfg.models.gemini.voiceName || (cfg.models.gemini.voices || {})[gender] || "", wsUrls: cfg.models.gemini.liveWs });
  }
  const M = cfg.models.openai;
  const t = await openaiRealtimeSecret(key, {
    type: "realtime", model: models.live, instructions: system,
    audio: {
      input: { transcription: { model: M.transcribe }, turn_detection: { type: "server_vad", silence_duration_ms: cfg.call.silenceToEndTurnMs } },
      output: { voice: (M.voices || {})[gender] || M.voice },
    },
  });
  return json({ provider, model: models.live, token: t.token, expiresAt: t.expiresAt, gender });
});

/* Backup voice mode: one interviewer turn through the text model. */
route("POST", "/api/sessions/:id/turn", async ({ env, uid, params, request, cfg }) => {
  const s = await getSession(env, uid, params.id);
  const b = await body(request);
  await rateLimit(env, uid, "ai", cfg.limits.aiCallsPerHour, 3600);
  const u = await getUser(env, uid); const p = profileOf(u);
  const provider = textProvider(u, p);
  const { key, models } = await keyWithModels(env, cfg, uid, provider);
  const history = (Array.isArray(b.history) ? b.history : []).slice(-60).map((h) => ({ role: h.role === "model" ? "model" : "user", text: str(h.text, 8000) }));
  const out = await generate(cfg, provider, key, models, {
    system: interviewerSystemPrompt(cfg, s, await resumeText(env, uid), str(b.tz, 60)),
    history, prompt: (str(b.prompt, 2000) || "[Continue the interview.]") + BACKUP_SUFFIX, temperature: 0.7, timeoutSeconds: 40,
  });
  return json({ text: out.text });
});

/* One scoring run. The browser averages runs and verifies quotes. */
route("POST", "/api/sessions/:id/score-run", async ({ env, uid, params, request, cfg }) => {
  const s = await getSession(env, uid, params.id);
  // Scoring passes only run for a claimed scoring (see PATCH). Blocks stray repeat requests.
  if (s.status !== "scoring" || now() - s.updated_at > 150000) throw new FriendlyError("not_scoring", "Scoring isn't running for this interview. Press Re-score.", 409);
  const b = await body(request);
  await rateLimit(env, uid, "ai", cfg.limits.aiCallsPerHour, 3600);
  const transcript = JSON.parse(s.transcript_json || "[]");
  if (transcript.filter((t) => t.role === "candidate").length < 2) throw new FriendlyError("too_short", "The interview was too short to score (fewer than 2 answers).");
  const u = await getUser(env, uid); const p = profileOf(u);
  const provider = textProvider(u, p);
  const { key, models } = await keyWithModels(env, cfg, uid, provider);
  const t0 = Date.now();
  const prompt = scoringPrompt(cfg, s, transcript, await resumeText(env, uid), str(b.tz, 60));
  const tl = (r) => `${provider} ${r.model || "-"} ${transcript.length}t ${Math.round(prompt.length / 1000)}kc ${Date.now() - t0}ms ${(r.attempts || []).some((a) => a === "retry") ? "retry" : "noretry"}`;
  let out;
  try {
    // Streamed: the limit is idle time between chunks (60 s, 120 s before the first), with a 240 s total cap that includes one retry on timeout.
    out = await generate(cfg, provider, key, models, { prompt, json: true, temperature: 0.4, stream: { firstSeconds: 120, idleSeconds: 60, totalSeconds: 240 } });
  } catch (e) {
    console.log("score_run_fail", tl(e), e.code, (e.attempts || []).join(" | "));
    await logEvent(env, uid, "score_run_fail", `${tl(e)} ${e.code}`);
    throw e;
  }
  console.log("score_run", tl(out), (out.attempts || []).join(" | "));
  await logEvent(env, uid, "score_run", tl(out));
  return json({ run: parseJSONLoose(out.text), model: out.model, provider });
});

route("POST", "/api/sessions/:id/camera", async ({ env, uid, params, cfg }) => {
  const s = await getSession(env, uid, params.id);
  if (s.call_type === "voice") return json(null);
  await rateLimit(env, uid, "ai", cfg.limits.aiCallsPerHour, 3600);
  const snaps = ((await env.DB.prepare("SELECT data_url FROM snapshots WHERE session_id = ? AND user_id = ? ORDER BY id").bind(params.id, uid).all()).results || []).map((x) => x.data_url);
  if (!snaps.length) return json({ notes: ["Camera was off, so there are no camera notes."], setup: [] });
  const u = await getUser(env, uid); const p = profileOf(u);
  const provider = textProvider(u, p);
  const { key, models } = await keyWithModels(env, cfg, uid, provider);
  const out = await generate(cfg, provider, key, models, { prompt: cameraPrompt(snaps.length), images: snaps, json: true, temperature: 0.2, timeoutSeconds: 60 });
  const j = parseJSONLoose(out.text);
  return json({ notes: (j.notes || []).map((x) => String(x).slice(0, 400)), setup: (j.setup || []).map((x) => String(x).slice(0, 400)) });
});

/* ---------- owner-only stats (ADMIN_EMAIL secret) ---------- */
// A user's very first call_started is "new"; every later one is "returning". Events are kept 400 days, longer than sessions.
export const NEW_RETURNING_SQL = `SELECT day, SUM(is_new) AS newc, COUNT(*) - SUM(is_new) AS retc FROM (
  SELECT date(e.created_at / 1000, 'unixepoch', '+330 minutes') AS day,
         (e.id = (SELECT MIN(x.id) FROM events x WHERE x.user_id = e.user_id AND x.name = 'call_started')) AS is_new
  FROM events e WHERE e.name = 'call_started' AND e.user_id IS NOT NULL) WHERE day >= ? GROUP BY day`;
route("GET", "/api/admin/stats", async ({ env, uid }) => {
  const u = await getUser(env, uid);
  const admin = (env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!admin || !u || String(u.email).toLowerCase() !== admin) return fail("not_found", "Not found.", 404);
  const DAYS = 30, t = now();
  const since = istDay(t - (DAYS - 1) * 86400e3);
  const DAY_SQL = "date(created_at / 1000, 'unixepoch', '+330 minutes')";
  const [visits, evs, logins, newRet, totals] = await Promise.all([
    env.DB.prepare("SELECT day, COUNT(*) AS visitors, SUM(hits) AS views FROM visits WHERE day >= ? GROUP BY day").bind(since).all(),
    env.DB.prepare(`SELECT ${DAY_SQL} AS day, name, COUNT(*) AS c FROM events WHERE name IN ('signin_click','signup','call_started','call_completed','scored') AND ${DAY_SQL} >= ? GROUP BY day, name`).bind(since).all(),
    env.DB.prepare(`SELECT ${DAY_SQL} AS day, COUNT(DISTINCT user_id) AS c FROM events WHERE name = 'login' AND ${DAY_SQL} >= ? GROUP BY day`).bind(since).all(),
    env.DB.prepare(NEW_RETURNING_SQL).bind(since).all(),
    env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS c FROM users"),
      env.DB.prepare("SELECT COUNT(DISTINCT user_id) AS c FROM api_keys"),
      env.DB.prepare("SELECT COUNT(*) AS c FROM sessions"),
      env.DB.prepare("SELECT COUNT(*) AS c FROM sessions WHERE status = 'scored'"),
      env.DB.prepare("SELECT COUNT(*) AS c FROM visits WHERE day = ?").bind(istDay(t)),
    ]),
  ]);
  const byDay = {};
  for (let i = DAYS - 1; i >= 0; i--) { const d = istDay(t - i * 86400e3); byDay[d] = { day: d, visitors: 0, views: 0, signinClicks: 0, signups: 0, activeUsers: 0, started: 0, completed: 0, scored: 0, newUsers: 0, returningUsers: 0 }; }
  for (const r of visits.results || []) if (byDay[r.day]) { byDay[r.day].visitors = r.visitors; byDay[r.day].views = r.views; }
  const key = { signin_click: "signinClicks", signup: "signups", call_started: "started", call_completed: "completed", scored: "scored" };
  for (const r of evs.results || []) if (byDay[r.day]) byDay[r.day][key[r.name]] = r.c;
  for (const r of logins.results || []) if (byDay[r.day]) byDay[r.day].activeUsers = r.c;
  for (const r of newRet.results || []) if (byDay[r.day]) { byDay[r.day].newUsers = r.newc; byDay[r.day].returningUsers = r.retc; }
  const [users, withKey, sessions, scored, today] = totals.map((x) => x.results[0].c);
  return json({ days: Object.values(byDay).reverse(), totals: { users, usersWithKey: withKey, interviews: sessions, interviewsScored: scored, visitorsToday: today } });
});

/* ---------- analytics + client errors (no content, no keys) ---------- */
const EVENT_NAMES = new Set(["onboarding_started", "device_check_ok", "device_check_failed", "call_dropped", "backup_mode", "rescored", "reinterview", "report_downloaded", "unsupported_browser"]);
route("POST", "/api/events", async ({ env, uid, request }) => {
  await rateLimit(env, uid, "events", 300, 3600);
  const b = await body(request);
  if (EVENT_NAMES.has(b.name)) await logEvent(env, uid, b.name, str(b.detail, 100));
  return json({ ok: true });
});
route("POST", "/api/errors", async ({ env, uid, request }) => {
  const b = await body(request);
  await rateLimit(env, uid, "errors", 60, 3600);
  await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (?, ?, ?, ?)").bind(uid, str(b.kind, 40) || "client", str(b.message, 500), now()).run();
  return json({ ok: true });
});

/* =====================================================================
   Entry
   ===================================================================== */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      ctx.waitUntil(countVisit(request, url, env));
      return env.ASSETS.fetch(request);
    }
    const secure = url.protocol === "https:";
    const startedAt = Date.now();
    let uid = null;
    try {
      // CSRF: state-changing requests must come from our own pages.
      if (request.method !== "GET") {
        const origin = request.headers.get("Origin");
        if (!origin || origin !== url.origin) return fail("bad_origin", "Request blocked.", 403);
        if (request.headers.get("X-Requested-With") !== "mi") return fail("bad_origin", "Request blocked.", 403);
      }
      for (const r of routes) {
        if (r.method !== request.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const cfg = await loadConfig(env);
        if (r.auth) {
          const sess = await readSession(env, request);
          // The account must still exist and the cookie must not predate a sign-out.
          const row = sess && (await env.DB.prepare("SELECT session_epoch FROM users WHERE id = ?").bind(sess.uid).first());
          if (!row || row.session_epoch !== sess.epoch) return fail("signed_out", "Please sign in again.", 401);
          uid = sess.uid;
          // Overall write budget per user, protects the database quota.
          if (request.method !== "GET") await rateLimit(env, uid, "writes", 1000, 3600);
        }
        return await r.handler({ env, ctx, request, url, params: m.groups || {}, cfg, uid, secure });
      }
      return fail("not_found", "Not found.", 404);
    } catch (e) {
      if (e instanceof FriendlyError) { await logFriendly(env, uid, url.pathname, e, startedAt); return fail(e.code, e.message, e.status); }
      console.error("api_error", url.pathname, e && e.stack);
      try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (NULL, 'server', ?, ?)").bind(`${url.pathname}: ${String(e && e.message).slice(0, 300)}`, now()).run(); } catch { /* ignore */ }
      return fail("server_error", "Something went wrong on our side. Try again in a moment.", 500);
    }
  },

  /* Daily retention clean-up. */
  async scheduled(event, env) {
    const cfg = await loadConfig(env);
    const day = 86400e3, t = now();
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM snapshots WHERE created_at < ?").bind(t - cfg.retention.snapshotsDays * day),
        env.DB.prepare("DELETE FROM sessions WHERE started_at < ?").bind(t - cfg.retention.sessionsDays * day),
        env.DB.prepare("DELETE FROM events WHERE created_at < ?").bind(t - 400 * day),
        env.DB.prepare("DELETE FROM errors WHERE created_at < ?").bind(t - 90 * day),
        env.DB.prepare("DELETE FROM visits WHERE day < ?").bind(istDay(t - 400 * day)),
        env.DB.prepare("DELETE FROM rate WHERE window_start < ?").bind(t - 2 * day),
      ]);
    } catch (e) { await cronError(env, "retention", e); } // must not stop the account clean-up below
    await purgeInactiveUsers(env, cfg, t);
  },
};

/* ---------- inactive-account removal ----------
   A limited number of accounts per run, each in its own try/catch, so one bad account or a big backlog
   cannot stop the run. Whatever is left is picked up by the next daily run. */
export const PURGE_BATCH = 20;
async function cronError(env, what, e) {
  console.error("cron_" + what, e && e.message);
  try { await env.DB.prepare("INSERT INTO errors (user_id, kind, message, created_at) VALUES (NULL, 'cron', ?, ?)").bind(`${what}: ${String(e && e.message).slice(0, 300)}`, now()).run(); } catch { /* never block */ }
}
export async function purgeInactiveUsers(env, cfg, t) {
  const day = 86400e3;
  let old = [];
  try {
    old = (await env.DB.prepare("SELECT id FROM users WHERE COALESCE(last_seen_at, created_at) < ? ORDER BY COALESCE(last_seen_at, created_at) LIMIT ?").bind(t - cfg.retention.inactiveAccountDays * day, PURGE_BATCH).all()).results || [];
  } catch (e) { await cronError(env, "purge_list", e); return { deleted: 0, failed: 0 }; }
  let deleted = 0, failed = 0;
  for (const u of old) {
    try {
      await env.DB.batch(["snapshots", "sessions", "resumes", "api_keys", "rate"].map((tb) => env.DB.prepare(`DELETE FROM ${tb} WHERE user_id = ?`).bind(u.id))
        .concat([
          env.DB.prepare("UPDATE events SET user_id = NULL WHERE user_id = ?").bind(u.id),
          env.DB.prepare("UPDATE errors SET user_id = NULL WHERE user_id = ?").bind(u.id),
          env.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.id),
        ]));
      deleted++;
    } catch (e) { failed++; await cronError(env, "purge_user", e); }
  }
  console.log("cron_purge", deleted, "deleted", failed, "failed");
  return { deleted, failed };
}
