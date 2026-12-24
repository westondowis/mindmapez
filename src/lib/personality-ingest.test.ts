import assert from "node:assert/strict";
import test from "node:test";
import { openTestDb, tid } from "./connectors/test-harness.ts";
import type { Sql } from "./sql-template.ts";
import { recordIngest } from "./personality-ingest.ts";

const SPOKEN = "A spoken line of my own.";
const PASTED = "Pasted from another assistant.";

/** The drift state as the database stores it, read back through the same columns the app uses. */
async function read(sql: Sql, userId: string) {
  const rows = await sql<{ style_mode: string; chars: number | string; items: number | string }>`
    select style_mode, style_chars_since_llm as chars, style_items_since_llm as items
    from user_settings where user_id = ${userId}
  `;
  const r = rows[0];
  return { style_mode: r?.style_mode, chars: Number(r?.chars), items: Number(r?.items) };
}

test("a fresh voice starts in rules with zero drift, counts spoken material, and skips un-opted-in imports", async () => {
  const db = await openTestDb();
  try {
    await db.migrate();
    const userId = tid("ingest-user");
    await db.sql`insert into "user" (id, name, email, "emailVerified") values (${userId}, ${userId}, ${`${userId}@example.test`}, true)`;
    await db.sql`insert into user_settings (user_id, plan, seeded, onboarded) values (${userId}, 'free', false, false)`;

    assert.deepEqual(await read(db.sql, userId), { style_mode: "rules", chars: 0, items: 0 });

    await recordIngest(db.sql, userId, SPOKEN, "voice");
    await recordIngest(db.sql, userId, PASTED, "import");
    await recordIngest(db.sql, userId, "   ", "voice");
    const afterVoice = await read(db.sql, userId);
    assert.equal(afterVoice.chars, SPOKEN.length);
    assert.equal(afterVoice.items, 1);

    await db.sql`update user_settings set style_include_imports = true where user_id = ${userId}`;
    await recordIngest(db.sql, userId, PASTED, "import");
    const afterImport = await read(db.sql, userId);
    assert.equal(afterImport.chars, SPOKEN.length + PASTED.length);
    assert.equal(afterImport.items, 2);
  } finally {
    await db.pg.close();
  }
});
