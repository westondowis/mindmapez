/**
 * Per-sector context for the brain overview dock: a description, how many branches
 * and memories the sector holds, and its top tags. Computed on the server from three
 * id-only queries (no bodies, no media), so the graph payload only grows by six small
 * objects. Pure helpers + one Sql loader so node tests run the exact queries on PGLite.
 */
import type { Sql } from "./sql-template.ts";
import { BRAIN_SECTORS, normalizeSectorId, type BrainSector, type BrainSectorId } from "./brain.ts";

export type SectorTagTier = "primary" | "secondary";
export type SectorTag = { name: string; tier: SectorTagTier };

export type SectorStats = {
  id: BrainSectorId;
  /** The user's own short description; "" when they never wrote one. */
  description: string;
  branchCount: number;
  memoryCount: number;
  /** Up to SECTOR_TOP_TAGS tags, primary before secondary, then by reach. */
  topTags: SectorTag[];
};

export const SECTOR_TOP_TAGS = 3;

export type SectorConceptRef = { id: string; sectorId: string };
export type SectorMemoryLink = { memoryId: string; conceptId: string };
export type SectorTagLink = { name: string; tier: string; targetType: string; targetId: string };

/** The user's own description, or "" while the sector still shows its built-in kicker. */
export function sectorDescription(sector: Pick<BrainSector, "id" | "kicker">): string {
  const kicker = sector.kicker.trim();
  const base = BRAIN_SECTORS.find((s) => s.id === sector.id)?.kicker ?? "";
  return kicker && kicker !== base ? kicker : "";
}

type TagTally = { tier: SectorTagTier; targets: Set<string> };

/** Primary first, then the tag reaching the most branches/memories, then A to Z. */
export function rankSectorTags(tally: Map<string, TagTally>, limit: number = SECTOR_TOP_TAGS): SectorTag[] {
  return [...tally.entries()]
    .sort(([an, a], [bn, b]) => {
      if (a.tier !== b.tier) return a.tier === "primary" ? -1 : 1;
      if (a.targets.size !== b.targets.size) return b.targets.size - a.targets.size;
      return an.localeCompare(bn);
    })
    .slice(0, Math.max(0, limit))
    .map(([name, t]) => ({ name, tier: t.tier }));
}

export function computeSectorStats(input: {
  sectors: Pick<BrainSector, "id" | "kicker">[];
  concepts: SectorConceptRef[];
  memoryLinks: SectorMemoryLink[];
  tagLinks: SectorTagLink[];
}): SectorStats[] {
  const conceptSector = new Map<string, BrainSectorId>();
  const branches = new Map<BrainSectorId, number>();
  for (const c of input.concepts) {
    const id = normalizeSectorId(c.sectorId);
    if (!id) continue;
    conceptSector.set(c.id, id);
    branches.set(id, (branches.get(id) ?? 0) + 1);
  }

  const memorySectors = new Map<string, Set<BrainSectorId>>();
  const memories = new Map<BrainSectorId, Set<string>>();
  for (const l of input.memoryLinks) {
    const id = conceptSector.get(l.conceptId);
    if (!id) continue;
    const own = memorySectors.get(l.memoryId) ?? new Set<BrainSectorId>();
    own.add(id);
    memorySectors.set(l.memoryId, own);
    const set = memories.get(id) ?? new Set<string>();
    set.add(l.memoryId);
    memories.set(id, set);
  }

  const tags = new Map<BrainSectorId, Map<string, TagTally>>();
  const tally = (sector: BrainSectorId, name: string, tier: SectorTagTier, target: string) => {
    const bySector = tags.get(sector) ?? new Map<string, TagTally>();
    const t = bySector.get(name) ?? { tier, targets: new Set<string>() };
    if (tier === "primary") t.tier = "primary";
    t.targets.add(target);
    bySector.set(name, t);
    tags.set(sector, bySector);
  };
  for (const l of input.tagLinks) {
    const name = l.name.trim();
    if (!name) continue;
    const tier: SectorTagTier = l.tier === "primary" ? "primary" : "secondary";
    const key = `${l.targetType}:${l.targetId}`;
    if (l.targetType === "sector") {
      const id = normalizeSectorId(l.targetId);
      if (id) tally(id, name, tier, key);
    } else if (l.targetType === "branch") {
      const id = conceptSector.get(l.targetId);
      if (id) tally(id, name, tier, key);
    } else if (l.targetType === "memory") {
      for (const id of memorySectors.get(l.targetId) ?? []) tally(id, name, tier, key);
    }
  }

  return input.sectors.map((s) => ({
    id: s.id,
    description: sectorDescription(s),
    branchCount: branches.get(s.id) ?? 0,
    memoryCount: memories.get(s.id)?.size ?? 0,
    topTags: rankSectorTags(tags.get(s.id) ?? new Map()),
  }));
}

/**
 * Load the id-only rows and fold them into per-sector stats. `concepts` are the
 * already-mapped graph concepts (their sectorId is normalized), so branch → sector
 * matches what the brain view draws.
 */
export async function loadSectorStats(
  sql: Sql,
  userId: string,
  sectors: Pick<BrainSector, "id" | "kicker">[],
  concepts: SectorConceptRef[],
): Promise<SectorStats[]> {
  const links = await sql<{ memory_id: string; concept_id: string }>`
    select distinct memory_id, concept_id from memory_concepts where user_id = ${userId}
  `;
  const tagRows = await sql<{ name: string; tier: string; target_type: string; target_id: string }>`
    select t.name, t.tier, tl.target_type, tl.target_id
      from tag_links tl
      join tags t on t.id = tl.tag_id and t.user_id = tl.user_id
     where tl.user_id = ${userId}
  `;
  return computeSectorStats({
    sectors,
    concepts,
    memoryLinks: links.map((r) => ({ memoryId: r.memory_id, conceptId: r.concept_id })),
    tagLinks: tagRows.map((r) => ({ name: r.name, tier: r.tier, targetType: r.target_type, targetId: r.target_id })),
  });
}
