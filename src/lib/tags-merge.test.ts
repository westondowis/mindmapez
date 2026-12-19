import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { addBranch, addMemory, openTestDb, type TestDb } from "./connectors/test-harness.ts";
import { ensureTag, mergeTagGroup, syncMemoryTags } from "./tags-core.ts";

const user = "merge-user";

describe("merging spelling-variant tags (PGLite, real migrations)", () => {
  let db: TestDb;
  before(async () => {
    db = await openTestDb();
    await db.migrate();
    await db.sql`insert into user_settings (user_id) values (${user})`;
  });
  after(async () => {
    await db.pg.close();
  });

  test("moves links, rewrites memory tag lists, deletes the variants and keeps the strongest tier", async () => {
    const branch = await addBranch(db.sql, user, "Deals");
    const m1 = await addMemory(db.sql, user, "Offer notes", [branch], { tags: ["real estate"] });
    const m2 = await addMemory(db.sql, user, "Cap rates", [branch], { tags: ["real-estate", "finance"] });
    const m3 = await addMemory(db.sql, user, "Both", [branch], { tags: ["real estate", "real-estate"] });
    await syncMemoryTags(db.sql, user, m1, ["real estate"]);
    await syncMemoryTags(db.sql, user, m2, ["real-estate", "finance"]);
    await syncMemoryTags(db.sql, user, m3, ["real estate", "real-estate"]);
    const a = (await ensureTag(db.sql, user, "real estate"))!;
    const b = (await ensureTag(db.sql, user, "real-estate"))!;
    await db.sql`update tags set tier = 'primary', is_manual_override = true where id = ${b.id}`;

    const res = await mergeTagGroup(db.sql, user, a.id, [b.id]);
    assert.deepEqual(res, { ok: true, merged: 1, name: "real estate" });

    const names = (await db.sql<{ name: string }>`select name from tags where user_id = ${user} order by name`).map((r) => r.name);
    assert.deepEqual(names, ["finance", "real estate"]);
    const primary = (await db.sql<{ tier: string; is_manual_override: boolean; occurrence_count: number }>`
      select tier, is_manual_override, occurrence_count from tags where id = ${a.id}
    `)[0]!;
    assert.equal(primary.tier, "primary");
    assert.equal(primary.is_manual_override, true);
    assert.equal(Number(primary.occurrence_count), 3);
    const list = async (id: string) => JSON.parse((await db.sql<{ tags_json: string }>`select tags_json from memories where id = ${id}`)[0]!.tags_json) as string[];
    assert.deepEqual(await list(m2), ["real estate", "finance"]);
    assert.deepEqual(await list(m3), ["real estate"]);
  });

  test("refuses unknown ids and an empty merge", async () => {
    const a = (await ensureTag(db.sql, user, "solo"))!;
    assert.equal((await mergeTagGroup(db.sql, user, a.id, [])).ok, false);
    assert.equal((await mergeTagGroup(db.sql, user, a.id, ["nope"])).ok, false);
    assert.equal((await mergeTagGroup(db.sql, "someone-else", a.id, [a.id])).ok, false);
  });
});
