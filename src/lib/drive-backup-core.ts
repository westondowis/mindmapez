/**
 * Pure helpers for Google Drive backups: file naming and reading the list of backups from a connector result.
 * Kept free of server and browser imports so they can be unit-tested directly.
 */

export const BACKUP_BASE = "MindMesh";
export const LATEST_FILE_NAME = `${BACKUP_BASE}.json`;

export type BackupEntry = { id: string; name: string; modifiedTime: string | null };

const BACKUP_NAME = /^MindMesh(-\d{4}-\d{2}-\d{2}-\d{6})?\.json$/i;

/** A timestamped name for a saved copy, such as MindMesh-2026-12-19-213200.json (UTC). */
export function backupFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${BACKUP_BASE}-${stamp}.json`;
}

/** True for the single latest file and for timestamped copies. Anything else in Drive is ignored. */
export function isMindBackupName(name: string): boolean {
  return BACKUP_NAME.test(name);
}

/**
 * Reads backup entries from a connector search result. Accepts the common shapes (files, results, items, or a bare array).
 * Keeps only MindMesh backup names, drops duplicates, and sorts newest first (entries with no time go last).
 * @param data Untrusted result data from the connector.
 */
export function parseBackupList(data: unknown): BackupEntry[] {
  const row = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const lists = [row?.files, row?.results, row?.items, Array.isArray(data) ? data : null];
  const list = lists.find((x): x is unknown[] => Array.isArray(x)) ?? [];
  const seen = new Set<string>();
  const out: BackupEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.file_id ?? rec.fileId ?? rec.id ?? "");
    const name = String(rec.name ?? rec.title ?? "");
    if (!id || !isMindBackupName(name) || seen.has(id)) continue;
    seen.add(id);
    const modified = rec.modifiedTime ?? rec.modified_time ?? rec.updatedAt ?? null;
    out.push({ id, name, modifiedTime: typeof modified === "string" ? modified : null });
  }
  return out.sort((a, b) => {
    if (a.modifiedTime && b.modifiedTime) return b.modifiedTime.localeCompare(a.modifiedTime);
    if (a.modifiedTime) return -1;
    if (b.modifiedTime) return 1;
    return a.name.localeCompare(b.name);
  });
}
