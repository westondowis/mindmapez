import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql } from "@/lib/db";
import { isAutoOnlyBranch, removalCandidates, type BranchRow } from "@/lib/branch-cleanup-core";

export type CleanupCandidate = BranchRow & { parentName: string | null; memoryTitles: string[] };

/**
 * Lists branches that only hold automatically filed memories. Read-only.
 */
export const listAutoFiledBranches = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const uid = context.userId;
    const rows = await sql<{ id: string; name: string; parent_name: string | null; auto_links: number; all_links: number; child_count: number }>`
      select c.id, c.name, p.name as parent_name,
        (select count(*)::int from connections x
           where x.user_id = ${uid} and x.source_type = 'memory' and x.target_type = 'concept'
             and x.target_id = c.id and x.reason like 'auto:%') as auto_links,
        (select count(*)::int from memory_concepts mc where mc.user_id = ${uid} and mc.concept_id = c.id) as all_links,
        (select count(*)::int from concepts k where k.user_id = ${uid} and k.parent_id = c.id) as child_count
      from concepts c
      left join concepts p on p.id = c.parent_id and p.user_id = ${uid}
      where c.user_id = ${uid}
    `;
    const branches: BranchRow[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      autoLinks: Number(r.auto_links),
      allLinks: Number(r.all_links),
      childCount: Number(r.child_count),
    }));
    const candidates = removalCandidates(branches);
    const out: CleanupCandidate[] = [];
    for (const c of candidates) {
      const titles = await sql<{ title: string | null }>`
        select m.title from memory_concepts mc join memories m on m.id = mc.memory_id
        where mc.user_id = ${uid} and mc.concept_id = ${c.id} order by m.created_at desc limit 25
      `;
      const parent = rows.find((r) => r.id === c.id);
      out.push({ ...c, parentName: parent?.parent_name ?? null, memoryTitles: titles.map((t) => t.title || "Untitled") });
    }
    return { ok: true as const, candidates: out };
  });

/**
 * Removes the chosen branches. Each one is re-checked on the server first, so a branch that has since received a
 * hand-filed memory or a sub-branch is skipped. Memories are kept; only the branch and its auto links are removed.
 */
export const removeAutoFiledBranches = createServerFn({ method: "POST" })
  .validator((input: { ids: string[] }) => input)
  .middleware([authMiddleware])
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const uid = context.userId;
    const removed: string[] = [];
    const skipped: string[] = [];
    for (const id of [...new Set(data.ids)].slice(0, 200)) {
      const [r] = await sql<{ auto_links: number; all_links: number; child_count: number }>`
        select
          (select count(*)::int from connections x where x.user_id = ${uid} and x.source_type = 'memory'
             and x.target_type = 'concept' and x.target_id = c.id and x.reason like 'auto:%') as auto_links,
          (select count(*)::int from memory_concepts mc where mc.user_id = ${uid} and mc.concept_id = c.id) as all_links,
          (select count(*)::int from concepts k where k.user_id = ${uid} and k.parent_id = c.id) as child_count
        from concepts c where c.id = ${id} and c.user_id = ${uid}
      `;
      if (!r || !isAutoOnlyBranch({ id, name: "", autoLinks: Number(r.auto_links), allLinks: Number(r.all_links), childCount: Number(r.child_count) })) {
        skipped.push(id);
        continue;
      }
      await sql`delete from connections where user_id = ${uid} and source_type = 'memory' and target_type = 'concept' and target_id = ${id}`;
      await sql`delete from concepts where id = ${id} and user_id = ${uid}`;
      removed.push(id);
    }
    return { ok: true as const, removed, skipped };
  });
