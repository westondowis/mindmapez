/**
 * Google OAuth 2.0 access tokens for the /mcp endpoint, as Gemini Enterprise sends them
 * when it calls a custom MCP connector. Verified with Google's tokeninfo endpoint, which
 * reports the OAuth client the token was issued to (aud), its remaining lifetime and the
 * account's verified email.
 *
 * Fails closed. An empty client allow-list, a token without the Google prefix, a
 * non-200, an audience outside the list, an unverified email or an expired token all
 * return null. The token travels in a POST body, not a URL, and is never echoed into
 * errors. Web Crypto only, like tokens.ts.
 */

export const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";

/** Google OAuth access tokens start with this prefix. Anything else is never sent to Google. */
export const GOOGLE_ACCESS_TOKEN_PREFIX = "ya29.";

export type GoogleIdentity = { sub: string; email: string; clientId: string; expiresAt: number };

export type VerifyGoogleOptions = {
  /** OAuth client IDs whose tokens this endpoint accepts. Empty means refuse everything. */
  clientIds: readonly string[];
  fetchImpl?: typeof fetch;
  now?: () => number;
};

type TokenInfo = {
  aud?: unknown;
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  expires_in?: unknown;
};

type CacheEntry = { identity: GoogleIdentity; until: number };

const MAX_CACHE_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 500;
const cache = new Map<string, CacheEntry>();

/** Splits a comma-separated list such as MCP_GOOGLE_CLIENT_IDS. */
export function parseClientIds(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function clearGoogleTokenCache(): void {
  cache.clear();
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function lookup(token: string, opts: VerifyGoogleOptions, now: number): Promise<GoogleIdentity | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(TOKENINFO_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ access_token: token }).toString(),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const info = (await res.json()) as TokenInfo;

    const clientId = typeof info.aud === "string" ? info.aud : null;
    if (!clientId || !opts.clientIds.includes(clientId)) return null;
    if (info.email_verified !== true && info.email_verified !== "true") return null;

    const email = typeof info.email === "string" ? info.email.trim().toLowerCase() : "";
    const sub = typeof info.sub === "string" ? info.sub : "";
    const lifetimeSeconds = Number(info.expires_in);
    if (!email || !sub || !Number.isFinite(lifetimeSeconds) || lifetimeSeconds <= 0) return null;

    return { sub, email, clientId, expiresAt: now + lifetimeSeconds * 1000 };
  } catch {
    return null;
  }
}

/**
 * Returns the verified Google identity for an access token, or null.
 * A good result is cached until the token expires or five minutes pass, whichever is sooner.
 */
export async function verifyGoogleAccessToken(token: string, opts: VerifyGoogleOptions): Promise<GoogleIdentity | null> {
  if (!token.startsWith(GOOGLE_ACCESS_TOKEN_PREFIX) || opts.clientIds.length === 0) return null;
  const now = (opts.now ?? Date.now)();
  const key = await sha256Hex(token);

  const cached = cache.get(key);
  if (cached && cached.until > now) return cached.identity;

  const identity = await lookup(token, opts, now);
  if (identity) {
    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
    cache.set(key, { identity, until: Math.min(identity.expiresAt, now + MAX_CACHE_MS) });
  }
  return identity;
}
