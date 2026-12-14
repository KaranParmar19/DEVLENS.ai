/**
 * Signed cookie and constant-time passcode verification utilities for
 * DevLens Studio owner/demo passcode access (Web Crypto API, Cloudflare Workers compatible).
 */

export const STUDIO_ACCESS_COOKIE = "devlens_studio_access";
export const STUDIO_ACCESS_TTL_SECONDS = 60 * 60 * 12; // 12 hours

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(buf);
}

/**
 * Constant-time string comparison via SHA-256 digest XOR (prevents both timing and length leaks).
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  if (ha.length !== hb.length) return false;
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

async function computeHmacHex(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`devlens-studio-access:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toHex(new Uint8Array(sig));
}

export async function signStudioAccessToken(
  secret: string,
  expiresAtMs = Date.now() + STUDIO_ACCESS_TTL_SECONDS * 1000,
): Promise<string> {
  const payload = `v1.${Math.floor(expiresAtMs)}`;
  const sig = await computeHmacHex(payload, secret);
  return `${payload}.${sig}`;
}

export async function verifyStudioAccessToken(
  token: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!token || !secret) return false;
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  const expectedSig = await computeHmacHex(`${parts[0]}.${parts[1]}`, secret);
  return constantTimeEqual(parts[2], expectedSig);
}

export function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return null;
}

export function buildStudioAccessSetCookie(
  token: string,
  isSecure: boolean,
  maxAgeSeconds = STUDIO_ACCESS_TTL_SECONDS,
): string {
  const flags = [
    `${STUDIO_ACCESS_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecure) flags.push("Secure");
  return flags.join("; ");
}
