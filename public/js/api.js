/* Small fetch wrapper for our API. Errors come back as plain-language messages. */
export class ApiError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export async function api(path, { method = "GET", body, timeout = 150000 } = {}) {
  const ctrl = new AbortController();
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

export const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return "UTC"; } };

/* Funnel events and error reports never include content or keys. */
export function track(name, detail) { api("/api/events", { method: "POST", body: { name, detail } }).catch(() => {}); }
export function reportError(kind, message) { api("/api/errors", { method: "POST", body: { kind, message: String(message).slice(0, 400) } }).catch(() => {}); }
