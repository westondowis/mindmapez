/**
 * Detects tags that are probably the same thing spelled differently ("real estate", "real-estate",
 * "real_estate", "realestate"). Pure rules only: nothing here merges anything. The user decides, per
 * group, which tag is the primary name or that every spelling is intentional.
 */
export type DupTag = {
  id: string;
  name: string;
  tier: "primary" | "secondary";
  isManualOverride: boolean;
  occurrenceCount: number;
};

export type DuplicateGroup<T extends DupTag = DupTag> = {
  /** Stable id for the exact set of spellings; changes when a spelling is added or removed. */
  signature: string;
  /** Spelling-insensitive key shared by every tag in the group. */
  key: string;
  tags: T[];
  /** Best guess for the canonical name; the user can pick another. */
  suggestedPrimaryId: string;
};

/** Letters and digits only, lowercased: separators, spacing and punctuation do not distinguish tags. */
export function tagDuplicateKey(name: string): string {
  return String(name)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Fewer separators first, then spaces over dashes/underscores: "real estate" reads best. */
function separatorRank(name: string): number {
  if (/[_]/.test(name)) return 3;
  if (/-/.test(name)) return 2;
  if (/\s/.test(name)) return 0;
  return 1;
}

/** Most-used first, then a locked or primary-tier tag, then the nicest spelling, then alphabetical. */
export function pickSuggestedPrimary<T extends DupTag>(tags: T[]): T {
  return [...tags].sort(
    (a, b) =>
      b.occurrenceCount - a.occurrenceCount ||
      Number(b.tier === "primary") - Number(a.tier === "primary") ||
      Number(b.isManualOverride) - Number(a.isManualOverride) ||
      separatorRank(a.name) - separatorRank(b.name) ||
      a.name.localeCompare(b.name),
  )[0]!;
}

export function duplicateSignature(tags: Pick<DupTag, "name">[]): string {
  return tags.map((t) => t.name).sort().join("|");
}

/**
 * Groups of two or more tags that share a key, minus groups the user already dismissed.
 * @param dismissed Signatures previously dismissed with "keep both".
 */
export function findDuplicateGroups<T extends DupTag>(tags: T[], dismissed: Iterable<string> = []): DuplicateGroup<T>[] {
  const skip = new Set(dismissed);
  const byKey = new Map<string, T[]>();
  for (const t of tags) {
    const key = tagDuplicateKey(t.name);
    if (!key) continue;
    const list = byKey.get(key) ?? [];
    list.push(t);
    byKey.set(key, list);
  }
  const out: DuplicateGroup<T>[] = [];
  for (const [key, list] of byKey) {
    if (list.length < 2) continue;
    const signature = duplicateSignature(list);
    if (skip.has(signature)) continue;
    out.push({ signature, key, tags: list, suggestedPrimaryId: pickSuggestedPrimary(list).id });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}
