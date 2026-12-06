/**
 * Turn whatever Better Auth (or the network) hands back into a message that names
 * the real cause. The login screen used to fall back to a bare "Sign-in failed"
 * whenever the failure was not an `Error` or carried no `message` (an HTML 500,
 * an empty body, a dropped connection), which hid the cause for every method.
 */

export type AuthErrorLike = {
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusText?: unknown;
};

/** Known Better Auth / OAuth codes → plain-language cause. */
const HINTS: Record<string, string> = {
  INVALID_ORIGIN: "this address is not a trusted origin for the sign-in server (BETTER_AUTH_URL / trusted origins)",
  INVALID_EMAIL_OR_PASSWORD: "wrong email or password",
  USER_ALREADY_EXISTS: "an account with this email already exists; sign in instead",
  ACCOUNT_NOT_LINKED: "this email belongs to an account created with a different sign-in method",
  account_not_linked: "this email belongs to an account created with a different sign-in method",
  state_mismatch: "the sign-in session expired or cookies are blocked; try again",
  invalid_code: "the provider rejected the sign-in code; try again",
  access_denied: "sign-in was cancelled",
  unable_to_get_user_info: "the sign-in provider did not return your profile",
  oauth_code_verification_failed: "the provider rejected the sign-in code; try again",
};

const asText = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Best-effort, never throws, never returns an empty string.
 * @param err An `Error`, a Better Auth `{ message, code, status, statusText }`, a string, or anything else.
 * @param fallback Lead-in used when nothing more specific is known.
 */
export function describeAuthError(err: unknown, fallback = "Sign-in failed"): string {
  if (typeof err === "string") return asText(err) || fallback;
  if (!err || typeof err !== "object") return fallback;
  const e = err as AuthErrorLike;
  const message = asText(e.message);
  const code = asText(e.code);
  const status = typeof e.status === "number" && e.status > 0 ? e.status : null;
  const statusText = asText(e.statusText);
  const hint = HINTS[code];

  const parts: string[] = [];
  if (message) parts.push(message);
  if (hint && !message.toLowerCase().includes(hint.slice(0, 12).toLowerCase())) parts.push(hint);
  if (!parts.length) {
    const http = status ? `HTTP ${status}${statusText ? ` ${statusText}` : ""}` : "";
    const detail = [code, http].filter(Boolean).join(", ");
    return detail ? `${fallback} (${detail})` : `${fallback}: no response from the sign-in server`;
  }
  const text = parts.join(": ");
  return status && status >= 500 && !message ? `${text} (HTTP ${status})` : text;
}

/** An error that keeps the original provider payload for logging. */
export class AuthRequestError extends Error {
  readonly detail: unknown;
  constructor(detail: unknown, fallback?: string) {
    super(describeAuthError(detail, fallback));
    this.name = "AuthRequestError";
    this.detail = detail;
  }
}

/**
 * Message for a redirect back from the OAuth callback, e.g. `/login?error=account_not_linked`.
 * Returns null when the query carries no error.
 */
export function oauthErrorFromSearch(search: string): string | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const code = asText(params.get("error"));
  if (!code) return null;
  const description = asText(params.get("error_description")).replace(/\+/g, " ");
  return describeAuthError({ code, message: description }, "Sign-in failed");
}
