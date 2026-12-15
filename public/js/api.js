/* Small fetch wrapper for our API. Errors come back as plain-language messages. */
export class ApiError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export async function api(path, { method = "GET", body, timeout = 150000, signal } = {}) {
  const ctrl = new AbortController();
  if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener("abort", () => ctrl.abort(), { once: true }); }
  const t = setTimeout(() => ctrl.abort(), timeout);
  let r;
  try {
    r = await fetch(path, {
      method, credentials: "same-origin", signal: ctrl.signal,
      headers: body !== undefined ? { "Content-Type": "application/json", "X-Requested-With": "mi" } : { "X-Requested-With": "mi" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError("network", navigator.onLine === false ? "You're offline. Check your internet connection and try again." : "Couldn't reach the server. Check your internet and try again.", 0);
  } finally { clearTimeout(t); }
  let data = null;
  try { data = await r.json(); } catch { /* empty body */ }
  if (!r.ok) {
    const err = data && data.error;
    if (r.status === 401 && path !== "/api/me") { location.href = "/"; }
    throw new ApiError(err?.code || "http_" + r.status, err?.message || "Something went wrong. Try again.", r.status);
  }
  return data;
}

/* POST that answers with one JSON object per line. onEvent gets { t } and { reset } as they arrive.
   Gives up only if the server goes silent for idle ms. */
export async function apiStream(path, body, onEvent, idle = 70000) {
  const ctrl = new AbortController();
  let t;
  const wait = () => { clearTimeout(t); t = setTimeout(() => ctrl.abort(), idle); };
  const offline = () => new ApiError("network", navigator.onLine === false ? "You're offline. Check your internet connection and try again." : "The connection dropped. Check your internet and try again.", 0);
  wait();
  try {
    let r;
    try {
      r = await fetch(path, { method: "POST", credentials: "same-origin", signal: ctrl.signal, headers: { "Content-Type": "application/json", "X-Requested-With": "mi" }, body: JSON.stringify(body) });
    } catch { throw offline(); }
    if (!r.ok) {
      const err = (await r.json().catch(() => null))?.error;
      if (r.status === 401) location.href = "/";
      throw new ApiError(err?.code || "http_" + r.status, err?.message || "Something went wrong. Try again.", r.status);
    }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      let chunk;
      try { chunk = await reader.read(); } catch { throw offline(); }
      if (chunk.done) throw offline(); // ended without "done"
      wait();
      buf += dec.decode(chunk.value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const e = JSON.parse(line);
        if (e.error) throw new ApiError(e.error.code, e.error.message, 502);
        if (e.done) return;
        onEvent(e);
      }
    }
  } finally { clearTimeout(t); }
}

export const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return "UTC"; } };

/* Funnel events and error reports never include content or keys. */
export function track(name, detail) { api("/api/events", { method: "POST", body: { name, detail } }).catch(() => {}); }
export function reportError(kind, message) { api("/api/errors", { method: "POST", body: { kind, message: String(message).slice(0, 400) } }).catch(() => {}); }
