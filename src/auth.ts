const COOKIE_NAME = "guard_session";
const SESSION_MAX_AGE_SECONDS = 43_200; // 12 hours
const SESSION_DOMAIN_PREFIX = "cf-spend-guard-session-v1:";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function verifySecret(provided: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = new TextEncoder().encode(`${SESSION_DOMAIN_PREFIX}${secret}`);
  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signPayload(secret: string, payload: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return new Uint8Array(sig);
}

function shouldUseSecureCookie(requestUrl: URL): boolean {
  const host = requestUrl.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
    return false;
  }
  return requestUrl.protocol === "https:";
}

export async function createSessionCookie(
  secret: string,
  requestUrl: URL,
  nowMs = Date.now(),
): Promise<{ cookieHeader: string; expiresAt: string }> {
  const expSec = Math.floor(nowMs / 1000) + SESSION_MAX_AGE_SECONDS;
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const payload = `${expSec}.${toBase64Url(nonceBytes)}`;
  const sig = await signPayload(secret, payload);
  const token = `${payload}.${toBase64Url(sig)}`;
  const secureFlag = shouldUseSecureCookie(requestUrl) ? "; Secure" : "";
  return {
    cookieHeader: `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureFlag}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export function clearSessionCookie(requestUrl: URL): string {
  const secureFlag = shouldUseSecureCookie(requestUrl) ? "; Secure" : "";
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
}

function extractCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

export async function verifySessionCookie(
  cookieHeader: string | null,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!secret) return false;
  const raw = extractCookie(cookieHeader, COOKIE_NAME);
  if (!raw) return false;
  const segments = raw.split(".");
  if (segments.length !== 3) return false;
  const [expStr, nonceStr, sigStr] = segments;
  if (!expStr || !nonceStr || !sigStr || !/^\d+$/.test(expStr)) return false;

  const expSec = Number(expStr);
  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(nowMs / 1000)) {
    return false;
  }

  const providedSig = fromBase64Url(sigStr);
  if (!providedSig) return false;

  const expectedSig = await signPayload(secret, `${expStr}.${nonceStr}`);
  if (providedSig.byteLength !== expectedSig.byteLength) return false;

  return crypto.subtle.timingSafeEqual(providedSig, expectedSig);
}

export interface AuthResult {
  ok: boolean;
  misconfigured: boolean;
  mode?: "header" | "cookie";
}

export async function authenticateRequest(request: Request, env: Env): Promise<AuthResult> {
  // Never fall back to CF_API_TOKEN! GUARD_API_KEY must be configured separately.
  const guardKey = (env.GUARD_API_KEY ?? "").trim();
  if (!guardKey) {
    return { ok: false, misconfigured: true };
  }

  const headerKey = request.headers.get("x-guard-key");
  if (headerKey !== null) {
    const ok = await verifySecret(headerKey, guardKey);
    if (ok) return { ok: true, misconfigured: false, mode: "header" };
  }

  const cookieOk = await verifySessionCookie(request.headers.get("Cookie"), guardKey);
  if (cookieOk) {
    return { ok: true, misconfigured: false, mode: "cookie" };
  }

  return { ok: false, misconfigured: false };
}
