/* Calls to AI providers with the user's own key. Runs only on the server. */

export class FriendlyError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

const PROVIDER_NAMES = { gemini: "Google Gemini", openai: "OpenAI", anthropic: "Anthropic Claude" };
export const PROVIDERS = Object.keys(PROVIDER_NAMES);

/** Turn a provider HTTP error into a plain-language error with a next step. */
async function providerError(provider, r) {
  let detail = "";
  try { const j = await r.json(); detail = j.error?.message || j.error?.type || JSON.stringify(j).slice(0, 200); } catch { /* ignore */ }
  const name = PROVIDER_NAMES[provider];
  const err = classify();
  err.detail = `${r.status} ${detail}`.slice(0, 300);
  return err;
  function classify() {
  if (r.status === 401 || r.status === 403 || (r.status === 400 && /api key|API_KEY|invalid.*key/i.test(detail))) {
    return new FriendlyError("key_invalid", `${name} rejected your API key. Open Settings, paste the key again (no spaces) and press Test key.`);
  }
  if (r.status === 429) {
    if (/per ?day|PerDay|daily/i.test(detail)) return new FriendlyError("quota_daily", `You've used today's free ${name} limit. It resets in about 24 hours, or add billing to your ${name} account.`, 429);
    if (/credit|billing|insufficient_quota/i.test(detail)) return new FriendlyError("quota_billing", `Your ${name} account has no credit left. Add credit in your ${name} account, or switch to another provider in Settings.`, 429);
    return new FriendlyError("quota_minute", `${name} says you're going too fast for your plan. Wait a minute and try again.`, 429);
  }
  if (r.status === 404) return new FriendlyError("model_missing", `${name} doesn't offer this model to your key. We'll try another one.`, 404);
  if (r.status >= 500) return new FriendlyError("provider_down", `${name} is having trouble right now. Try again in a few minutes.`, 503);
  return new FriendlyError("provider_error", `${name} couldn't complete the request. Try again; if it keeps failing, try another provider.`, 502);
  }
}

async function timedFetch(url, init, seconds) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), seconds * 1000);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); }
  catch (e) {
    if (e.name === "AbortError") throw new FriendlyError("timeout", "The AI took too long to answer. Try again.", 504);
    throw new FriendlyError("network", "Our server couldn't reach the AI provider. Try again in a moment.", 502);
  }
  finally { clearTimeout(t); }
}

/* ---------- model discovery ---------- */
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";

export async function listModels(provider, key) {
  if (provider === "gemini") {
    let all = [], token = "";
    do {
      const r = await timedFetch(`${GEMINI}/models?pageSize=1000${token ? "&pageToken=" + encodeURIComponent(token) : ""}`, { headers: { "x-goog-api-key": key } }, 20);
      if (!r.ok) throw await providerError(provider, r);
      const j = await r.json();
      all = all.concat((j.models || []).map((m) => ({ id: m.name.replace("models/", ""), methods: m.supportedGenerationMethods || [] })));
      token = j.nextPageToken || "";
    } while (token);
    return all;
  }
  if (provider === "openai") {
    const r = await timedFetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` } }, 20);
    if (!r.ok) throw await providerError(provider, r);
    return ((await r.json()).data || []).map((m) => ({ id: m.id, methods: [] }));
  }
  if (provider === "anthropic") {
    const r = await timedFetch("https://api.anthropic.com/v1/models?limit=1000", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }, 20);
    if (!r.ok) throw await providerError(provider, r);
    return ((await r.json()).data || []).map((m) => ({ id: m.id, methods: [] }));
  }
  throw new FriendlyError("bad_provider", "Unknown provider.");
}

/** Pick usable models for this key. Returns { text: [...], live: id|null, search: [...] }. */
export async function pickModels(cfg, provider, key) {
  const models = await listModels(provider, key);
  const ids = new Set(models.map((m) => m.id));
  const M = cfg.models[provider];
  if (provider === "gemini") {
    const has = (n, method) => models.some((m) => m.id === n && m.methods.includes(method));
    const text = M.text.filter((n) => has(n, "generateContent"));
    const anyFlash = models.find((m) => /flash/.test(m.id) && m.methods.includes("generateContent"));
    const live = M.live.find((n) => has(n, "bidiGenerateContent")) || (models.find((m) => m.methods.includes("bidiGenerateContent")) || {}).id || null;
    return { text: text.length ? text : anyFlash ? [anyFlash.id] : [], live, search: (M.search || []).filter((n) => has(n, "generateContent")),
      fast: (M.fast || []).filter((n) => has(n, "generateContent")), thinking: M.thinking || {} };
  }
  const text = M.text.filter((n) => ids.has(n));
  if (!text.length) {
    // Fall back to any sensible chat model the key has.
    const fallback = provider === "openai" ? models.find((m) => /^gpt-[45]/.test(m.id) && !/realtime|audio|transcribe|tts|image|search/.test(m.id))
      : models.find((m) => /^claude-/.test(m.id));
    if (fallback) text.push(fallback.id);
  }
  const live = provider === "openai" ? (M.live.find((n) => ids.has(n)) || (models.find((m) => /realtime/.test(m.id) && !/preview-2024/.test(m.id)) || {}).id || null) : null;
  return { text, live, search: provider === "anthropic" || provider === "openai" ? text : [] };
}

/* ---------- text generation ----------
   opts: { system, prompt, history:[{role:"user"|"model", text}], images:[dataURL], json, search, fast, temperature, timeoutSeconds }
   fast: try the provider's quicker models first (brief). */
export async function generate(cfg, provider, key, models, opts) {
  let candidates = opts.search && models.search.length ? [...new Set(models.search.concat(models.text))] : models.text;
  if (opts.fast && models.fast && models.fast.length) candidates = [...new Set(models.fast.concat(candidates))];
  if (!candidates.length) throw new FriendlyError("no_model", "Your key can't use any of the AI models this app needs. Try another provider in Settings.");
  let lastErr;
  const attempts = []; // per-model trace (no content) so slow or failed calls can be diagnosed from logs
  for (const model of candidates) {
    const useSearch = !!opts.search && models.search.includes(model);
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = Date.now();
      try {
        const out = await generateOnce(provider, key, model, { ...opts, search: useSearch, thinking: models.thinking }, opts.timeoutSeconds || cfg.requestTimeoutSeconds);
        if (!out.text) throw new FriendlyError("empty", "The AI returned an empty answer. Try again.", 502);
        attempts.push(`${model}${useSearch ? "+s" : ""} ok ${Date.now() - t0}ms${useSearch && !out.searched ? " nogrounding" : ""}`);
        return { text: out.text, model, searched: out.searched, attempts };
      } catch (e) {
        lastErr = e;
        attempts.push(`${model}${useSearch ? "+s" : ""} ${e.code} ${Date.now() - t0}ms ${(e.detail || "").slice(0, 120)}`);
        e.attempts = attempts;
        if (e.code === "key_invalid" || e.code === "quota_billing") throw e;
        // Gemini free-tier quotas are per model, so a quota error on one model is worth trying the next.
        if (String(e.code).startsWith("quota") && provider !== "gemini") throw e;
        if (e.code === "provider_down" && attempt === 0) { await new Promise((r) => setTimeout(r, 2000)); continue; }
        if (e.code === "timeout") throw e; // another model would make the user wait the full timeout again
        break; // try the next model
      }
    }
  }
  throw lastErr;
}

function dataUrlParts(d) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(d || "");
  return m ? { mime: m[1], data: m[2] } : null;
}

async function generateOnce(provider, key, model, o, timeout) {
  const history = o.history || [];
  const images = (o.images || []).map(dataUrlParts).filter(Boolean);

  if (provider === "gemini") {
    const contents = history.map((h) => ({ role: h.role === "model" ? "model" : "user", parts: [{ text: h.text }] }));
    contents.push({ role: "user", parts: [{ text: o.prompt }, ...images.map((i) => ({ inline_data: { mime_type: i.mime, data: i.data } }))] });
    const body = { contents, generationConfig: { temperature: o.temperature ?? 0.4 } };
    if (o.system) body.system_instruction = { parts: [{ text: o.system }] };
    if (o.json) body.generationConfig.responseMimeType = "application/json";
    if (o.search) body.tools = [{ google_search: {} }];
    const level = geminiThinking(model, o.thinking);
    if (level) body.generationConfig.thinkingConfig = level;
    const send = () => timedFetch(`${GEMINI}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body),
    }, timeout);
    let r = await send();
    if (r.status === 400 && level) {
      // A thinking level this model doesn't accept: retry once with the model's default instead of losing the model.
      const err = await providerError(provider, r.clone());
      if (/thinking/i.test(err.detail || "")) { delete body.generationConfig.thinkingConfig; r = await send(); }
    }
    if (!r.ok) throw await providerError(provider, r);
    const j = await r.json();
    const cand = (j.candidates || [])[0] || {};
    const gm = cand.groundingMetadata || {};
    const searched = !!o.search && ((gm.webSearchQueries || []).length > 0 || (gm.groundingChunks || []).length > 0);
    return { text: (cand.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("").trim(), searched };
  }

  if (provider === "openai") {
    const input = history.map((h) => ({ role: h.role === "model" ? "assistant" : "user", content: h.text }));
    input.push({ role: "user", content: [{ type: "input_text", text: o.prompt }, ...images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.data}` }))] });
    const body = { model, input };
    if (o.system) body.instructions = o.system;
    if (o.json) body.text = { format: { type: "json_object" } };
    if (o.search) body.tools = [{ type: "web_search" }];
    if (/^gpt-5/.test(model)) body.reasoning = { effort: "low" }; // default "medium" is much slower
    const r = await timedFetch("https://api.openai.com/v1/responses", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body),
    }, timeout);
    if (!r.ok) throw await providerError(provider, r);
    const j = await r.json();
    const searched = !!o.search && (j.output || []).some((x) => x.type === "web_search_call");
    if (typeof j.output_text === "string") return { text: j.output_text.trim(), searched };
    return { text: (j.output || []).flatMap((x) => x.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("").trim(), searched };
  }

  if (provider === "anthropic") {
    const messages = [];
    for (const h of history) {
      const role = h.role === "model" ? "assistant" : "user";
      if (messages.length && messages[messages.length - 1].role === role) messages[messages.length - 1].content += "\n" + h.text;
      else messages.push({ role, content: h.text });
    }
    const content = [...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text: o.prompt + (o.json ? "\n\nReturn ONLY valid JSON, no other text." : "") }];
    if (messages.length && messages[messages.length - 1].role === "user") messages.push({ role: "assistant", content: "(continuing)" });
    messages.push({ role: "user", content });
    const body = { model, max_tokens: 8000, messages, temperature: o.temperature ?? 0.4 };
    if (o.system) body.system = o.system;
    if (o.search) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
    const r = await timedFetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify(body),
    }, timeout);
    if (!r.ok) throw await providerError(provider, r);
    const j = await r.json();
    const searched = !!o.search && (j.content || []).some((c) => c.type === "server_tool_use" || c.type === "web_search_tool_result");
    return { text: (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim(), searched };
  }
  throw new FriendlyError("bad_provider", "Unknown provider.");
}

/** Thinking config for a Gemini model: a level from config, "low" for other Gemini 3+/4 models, off for 2.5 Flash. */
export function geminiThinking(model, map) {
  if (map && map[model]) return { thinkingLevel: map[model] };
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-([3-9]|\d{2})/.test(model) && !/image|banana|live|tts|embedding/.test(model)) return { thinkingLevel: "low" };
  return null;
}

/* ---------- short-lived tokens for the live call ---------- */

/** Gemini Live: ephemeral token locked to one model + config. The browser never sees the real key. */
export async function geminiLiveToken(key, model, lengthMin, setup) {
  const now = Date.now();
  const make = (config) => ({
    uses: 1,
    expireTime: new Date(now + (Number(lengthMin) + 15) * 60e3).toISOString(), // call length + 15 min for reconnects
    newSessionExpireTime: new Date(now + 2 * 60e3).toISOString(),             // must start within 2 min
    // REST shape: the token carries a BidiGenerateContentSetup. fieldMask locks only these fields;
    // everything else (voice activity, resumption handle, compression) comes from the browser's setup.
    bidiGenerateContentSetup: { model: "models/" + model, ...(config || {}) },
    fieldMask: config ? "model,systemInstruction,generationConfig.responseModalities" : "model",
  });
  // Ephemeral tokens live on v1alpha; v1beta is a fallback in case Google moves them.
  const call = async (b) => {
    let res;
    for (const v of ["v1alpha", "v1beta"]) {
      res = await timedFetch(`https://generativelanguage.googleapis.com/${v}/auth_tokens`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(b) }, 20);
      if (res.ok || ![400, 404].includes(res.status)) return res;
    }
    return res;
  };
  // Lock the token to our interviewer setup. If Google rejects the config shape, fall back to a model-only lock.
  let body = make(setup);
  let r = await call(body);
  if (r.status === 400 && setup) { body = make(null); r = await call(body); }
  if (!r.ok) throw await providerError("gemini", r);
  const j = await r.json();
  const token = j.name || j.token?.name;
  if (!token) throw new FriendlyError("token_failed", "Couldn't start the live call with Google. Try again.", 502);
  return { token, expiresAt: body.expireTime };
}

/** OpenAI Realtime: ephemeral client secret with the session config baked in. */
export async function openaiRealtimeSecret(key, session) {
  const r = await timedFetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ expires_after: { anchor: "created_at", seconds: 120 }, session }),
  }, 20);
  if (!r.ok) throw await providerError("openai", r);
  const j = await r.json();
  if (!j.value) throw new FriendlyError("token_failed", "Couldn't start the live call with OpenAI. Try again.", 502);
  return { token: j.value, expiresAt: j.expires_at };
}
