/** Pure status helpers for the Settings screen. No DOM, no I/O, so they run under node --test. */

export type SyncTone = "ok" | "idle" | "stale";

const IDLE_LABEL = "Saves to your account as you capture and move nodes.";
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** "just now", "12m ago", "3h ago", "2d ago". */
export function relativeAge(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * The one sync indicator for Sync & backups. `now` is passed in so the result is deterministic under test.
 * Missing or unreadable timestamps fall back to the idle hint; anything older than a day is marked stale.
 */
export function syncStatus(lastSavedAt: string | null | undefined, now: number): { tone: SyncTone; label: string } {
  const at = lastSavedAt ? Date.parse(lastSavedAt) : Number.NaN;
  if (!Number.isFinite(at)) return { tone: "idle", label: IDLE_LABEL };
  const age = now - at;
  const when = relativeAge(age);
  if (age > STALE_AFTER_MS) return { tone: "stale", label: `Last saved ${when}.` };
  return { tone: "ok", label: `Saved to your account · ${when}` };
}
