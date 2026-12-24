import type { Sql } from "./sql-template.ts";
import { ingestCounts, type SampleSource } from "./personality.ts";

/**
 * Count new material toward the next LLM sync. Imports count only when the user opted in. Pass the transaction handle
 * when the ingest is part of a write, so the count and the write land together or not at all.
 * Kept to relative imports so the database test can load it without the app's aliases.
 */
export async function recordIngest(sql: Sql, userId: string, text: string, source: SampleSource): Promise<void> {
  const rows = await sql<{ include: boolean | null }>`
    select style_include_imports as include from user_settings where user_id = ${userId}
  `;
  const c = ingestCounts(text, source, rows[0]?.include === true);
  if (c.items === 0) return;
  await sql`
    update user_settings set style_chars_since_llm = style_chars_since_llm + ${c.chars},
      style_items_since_llm = style_items_since_llm + ${c.items}
    where user_id = ${userId}
  `;
}
