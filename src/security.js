/* Crypto helpers: API key encryption, signed session cookies, Google ID token check. */

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (buf) => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s) => unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));

function requireSecret(env, name) {
  const v = env[name];
  if (!v || v.length < 32) throw new Error(`Server misconfigured: secret ${name} is missing or shorter than 32 characters.`);
  return v;
}

/* ---------- AES-GCM for API keys ---------- */
async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(requireSecret(env, "KEY_ENCRYPTION_SECRET")));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptSecret(env, plain, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await aesKey(env), enc.encode(plain));
  return { ciphertext: b64(ct), iv: b64(iv) };
}
export async function decryptSecret(env, ciphertext, iv, aad) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(aad) }, await aesKey(env), unb64(ciphertext));
  return dec.decode(pt);
}

/* ---------- Signed session cookie ---------- */
const COOKIE = "mi_session";
const SESSION_DAYS = 7;
async function hmacKey(env) {
  return crypto.subtle.importKey("raw", enc.encode(requireSecret(env, "SESSION_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function makeSessionCookie(env, userId, epoch, secure) {
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const payload = b64url(enc.encode(JSON.stringify({ u: userId, e: exp, p: epoch || 0 })));
  const sig = b64url(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(payload)));
  return `${COOKIE}=${payload}.${sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? "; Secure" : ""}`;
}
export function clearSessionCookie(secure) {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}
export async function readSession(env, request) {
  try {
    const cookie = request.headers.get("Cookie") || "";
    const m = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    if (!m) return null;
    const [payload, sig] = m[1].split(".");
    if (!payload || !sig) return null;
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64url(sig), enc.encode(payload));
    if (!ok) return null;
    const { u, e, p } = JSON.parse(dec.decode(unb64url(payload)));
    return e > Date.now() ? { uid: u, epoch: p || 0 } : null;
  } catch (err) {
    // A garbled cookie is just "not signed in". A missing server secret must still surface.
    if (/misconfigured/.test(String(err && err.message))) throw err;
    return null;
  }
}

/* ---------- Google ID token (Sign in with Google) ---------- */
let jwksCache = { at: 0, keys: [] };
async function googleKeys() {
  if (Date.now() - jwksCache.at < 3600e3 && jwksCache.keys.length) return jwksCache.keys;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!r.ok) throw new Error("Couldn't reach Google to check the sign-in.");
  jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  return jwksCache.keys;
}
export async function verifyGoogleIdToken(env, idToken) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("Invalid sign-in token.");
  const header = JSON.parse(dec.decode(unb64url(parts[0])));
  const claims = JSON.parse(dec.decode(unb64url(parts[1])));
  if (header.alg !== "RS256") throw new Error("Invalid sign-in token.");
  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("Sign-in token key not recognised. Try again.");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64url(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("Invalid sign-in token.");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) throw new Error("Invalid sign-in issuer.");
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new Error("Sign-in token is for another app.");
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error("Sign-in expired. Try again.");
  if (!claims.email_verified) throw new Error("Your Google email isn't verified.");
  return { sub: claims.sub, email: claims.email, name: claims.name || "" };
}

export const randomId = (prefix = "") => prefix + b64url(crypto.getRandomValues(new Uint8Array(12)));
