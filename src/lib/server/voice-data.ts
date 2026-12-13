import type { Sql } from "../sql-template.ts";
import { escapeLike, likePatterns } from "../search-tokens.ts";
import { extractKeywords } from "../voice.ts";
import { z } from "zod";

export const voiceTool = z.discriminatedUnion("name", [
  z.object({ name: z.literal("search_brain"), query: z.string().trim().min(1).max(200) }).strict(),
  z
    .object({ name: z.literal("navigate_branch"), branch: z.string().trim().min(1).max(128) })
    .strict(),
  z
    .object({ name: z.literal("ingest_thought"), text: z.string().trim().min(1).max(8000) })
    .strict(),
]);

// Start at allowed roots. Orphans, cycles and descendants of a blocked node never enter scope.
// Every query binds $1 to the authenticated identity, never a model argument.
export const voiceScope = `with recursive branches as (
  select id, name, sector_id, parent_id, voice_pinned from concepts
  where user_id = $1 and access_policy = 'allow' and parent_id is null
  union all
  select c.id, c.name, c.sector_id, c.parent_id, c.voice_pinned from concepts c
  join branches b on c.parent_id = b.id where c.user_id = $1 and c.access_policy = 'allow'
), visible as (
  select m.* from memories m where m.user_id = $1 and m.access_policy = 'allow'
  and not exists (select 1 from memory_concepts mc left join branches b on b.id = mc.concept_id
    where mc.memory_id = m.id and (mc.user_id <> $1 or b.id is null))
) `;

type Branch = {
  id: string;
  name: string;
  sector_id: string | null;
  parent_id: string | null;
  voice_pinned: boolean;
};
type Memory = {
  id: string;
  title: string;
  body: string;
  ai_summary: string | null;
  emotion: string | null;
  tags_json: string;
  created_at: string | Date;
};

export function voiceBranches(
  sql: Sql,
  userId: string,
  sector: string | null = null,
  active: string | null = null,
) {
  return sql.query<Branch>(
    voiceScope +
      `select * from branches
    order by (id = $3) desc nulls last, voice_pinned desc, (sector_id = $2) desc nulls last, name limit 80`,
    [userId, sector, active],
  );
}

export function resolveBranch(sql: Sql, userId: string, branch: string) {
  return sql.query<Branch>(
    voiceScope +
      `select * from branches where id = $2 or lower(name) = lower($2)
    order by (id = $2) desc limit 2`,
    [userId, branch],
  );
}

export function pinBranch(sql: Sql, userId: string, id: string, pinned: boolean) {
  return sql.query(
    voiceScope +
      `update concepts set voice_pinned = $3
    where user_id = $1 and id = $2 and id in (select id from branches) returning id`,
    [userId, id, pinned],
  );
}

export function voiceMemories(sql: Sql, userId: string, query: string, limit = 6) {
  const patterns = likePatterns(query);
  if (!patterns.length && query) patterns.push("%" + escapeLike(query) + "%");
  return sql.query<Memory>(
    voiceScope +
      `select id, left(title,160) as title, left(body,600) as body,
    left(ai_summary,360) as ai_summary, emotion, tags_json, created_at from visible
    where $2 = '' or title ilike any($3::text[]) or body ilike any($3::text[])
      or ai_summary ilike any($3::text[]) or tags_json ilike any($3::text[])
    order by (lower(title) = lower($2)) desc, created_at desc limit $4`,
    [userId, query, patterns, limit],
  );
}

const brief = (m: Memory) => ({ title: m.title, excerpt: (m.ai_summary || m.body).slice(0, 220) });
const branchInfo = (b: Branch) => ({ id: b.id, name: b.name.slice(0, 100), sector: b.sector_id });

export async function voiceContext(
  sql: Sql,
  userId: string,
  sector: string | null,
  active: string | null,
) {
  const [branches, recent] = await Promise.all([
    voiceBranches(sql, userId, sector, active),
    voiceMemories(sql, userId, "", 4),
  ]);
  return {
    sector,
    active: branches.filter((b) => b.id === active).map(branchInfo)[0] ?? null,
    pinned: branches
      .filter((b) => b.voice_pinned)
      .slice(0, 12)
      .map(branchInfo),
    nearby: branches
      .filter((b) => !b.voice_pinned && b.sector_id === sector && sector)
      .slice(0, 8)
      .map(branchInfo),
    recent: recent.map(brief),
  };
}

export async function executeVoiceTool(sql: Sql, userId: string, input: unknown) {
  const tool = voiceTool.parse(input);
  if (tool.name === "ingest_thought") {
    // Preserve the existing manual review boundary. The model cannot set a destination or approve it.
    const text = tool.text;
    await sql`insert into pending_reviews (id,user_id,raw,key_points_json,keywords_json,action)
      values (${crypto.randomUUID()},${userId},${text},${JSON.stringify([text.slice(0, 200)])},${JSON.stringify(extractKeywords(text))},'memory')`;
    return { queued: true as const };
  }
  if (tool.name === "navigate_branch") {
    const rows = await resolveBranch(sql, userId, tool.branch);
    return rows.length === 1
      ? { navigate: branchInfo(rows[0]) }
      : { error: "No unique accessible branch" };
  }
  const [rows, memories] = await Promise.all([
    sql.query<Branch>(
      voiceScope + "select * from branches where name ilike $2 order by name limit 8",
      [userId, "%" + escapeLike(tool.query) + "%"],
    ),
    voiceMemories(sql, userId, tool.query),
  ]);
  return { branches: rows.map(branchInfo), memories: memories.map(brief) };
}
