import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { defaultSectors, mergeSectors } from "./brain.ts";
import { addBranch, addMemory, openTestDb, tid, type TestDb } from "./connectors/test-harness.ts";
import { computeSectorStats, loadSectorStats, rankSectorTags, sectorDescription } from "./sector-stats.ts";

describe("sector stats: pure rules", () => {
  test("description is the user's own kicker, empty while the built-in one shows", () => {
    const [frontal] = defaultSectors();
    assert.equal(sectorDescription(frontal!), "");
    assert.equal(sectorDescription({ id: "frontal", kicker: "  Deals and the CRM  " }), "Deals and the CRM");
    const merged = mergeSectors([{ id: "frontal", label: "Work-Life", kicker: "Planning & decisions" }]);
    assert.equal(sectorDescription(merged[0]!), "");
  });

  test("tags rank primary first, then by reach, then A to Z, capped at 3", () => {
    const tally = new Map([
      ["zeta", { tier: "secondary" as const, targets: new Set(["a", "b", "c", "d"]) }],
      ["alpha", { tier: "secondary" as const, targets: new Set(["a", "b"]) }],
      ["beta", { tier: "secondary" as const, targets: new Set(["x", "y"]) }],
      ["core", { tier: "primary" as const, targets: new Set(["a"]) }],
    ]);
    assert.deepEqual(rankSectorTags(tally).map((t) => t.name), ["core", "zeta", "alpha"]);
    assert.deepEqual(rankSectorTags(tally, 1), [{ name: "core", tier: "primary" }]);
    assert.deepEqual(rankSectorTags(new Map()), []);
  });

  test("counts branches and distinct memories per sector and maps tags through branches and memories", () => {
    const stats = computeSectorStats({
      sectors: defaultSectors(),
      concepts: [
        { id: "work", sectorId: "frontal" },
        { id: "deals", sectorId: "frontal" },
        { id: "fam", sectorId: "temporal" },
        { id: "legacy", sectorId: "ideas" },
      ],
      memoryLinks: [
        { memoryId: "m1", conceptId: "work" },
        { memoryId: "m1", conceptId: "deals" },
        { memoryId: "m2", conceptId: "deals" },
        { memoryId: "m3", conceptId: "fam" },
        { memoryId: "m4", conceptId: "missing" },
      ],
      tagLinks: [
        { name: "deals", tier: "secondary", targetType: "memory", targetId: "m1" },
        { name: "deals", tier: "secondary", targetType: "memory", targetId: "m2" },
        { name: "career", tier: "primary", targetType: "branch", targetId: "work" },
        { name: "mom", tier: "secondary", targetType: "memory", targetId: "m3" },
        { name: "sleep", tier: "primary", targetType: "sector", targetId: "brainstem" },
        { name: "   ", tier: "primary", targetType: "sector", targetId: "brainstem" },
        { name: "ghost", tier: "primary", targetType: "memory", targetId: "nope" },
      ],
    });
    const by = Object.fromEntries(stats.map((s) => [s.id, s]));
    // "ideas" is the legacy id for frontal, so that branch counts there too.
    assert.equal(by.frontal!.branchCount, 3);
    assert.equal(by.frontal!.memoryCount, 2, "m1 is linked twice but counted once");
    assert.deepEqual(by.frontal!.topTags, [
      { name: "career", tier: "primary" },
      { name: "deals", tier: "secondary" },
    ]);
    assert.equal(by.temporal!.memoryCount, 1);
    assert.deepEqual(by.temporal!.topTags.map((t) => t.name), ["mom"]);
    assert.deepEqual(by.brainstem!.topTags, [{ name: "sleep", tier: "primary" }]);
    assert.equal(by.cerebellum!.branchCount, 0);
    assert.equal(by.cerebellum!.memoryCount, 0);
    assert.deepEqual(by.cerebellum!.topTags, []);
    assert.equal(stats.length, 6);
  });
});

describe("sector stats: loader on the real schema", () => {
  let db: TestDb;
  const user = "user-sector-stats";
  before(async () => {
    db = await openTestDb();
    await db.migrate();
  });
  after(async () => {
    await db.pg.close();
  });

  test("reads memory links and tag links and folds them per sector", async () => {
    const { sql } = db;
    const work = await addBranch(sql, user, "Work-Life", { sectorId: "frontal" });
    const deals = await addBranch(sql, user, "Real-Estate", { parentId: work, sectorId: "frontal" });
    const golf = await addBranch(sql, user, "Golf", { sectorId: "cerebellum" });
    const m1 = await addMemory(sql, user, "Cap rate", [deals]);
    const m2 = await addMemory(sql, user, "Offer script", [deals, work]);
    await addMemory(sql, user, "Grip", [golf]);
    // Someone else's rows never leak in.
    const other = await addBranch(sql, "someone-else", "Other", { sectorId: "frontal" });
    await addMemory(sql, "someone-else", "Other memory", [other]);

    const tag = async (name: string, tier: "primary" | "secondary", targetType: string, targetId: string) => {
      const rows = await sql<{ id: string }>`
        insert into tags (id, user_id, name, slug, tier) values (${tid(name)}, ${user}, ${name}, ${name}, ${tier})
        on conflict (user_id, name) do update set tier = excluded.tier returning id
      `;
      await sql`insert into tag_links (tag_id, user_id, target_type, target_id) values (${rows[0]!.id}, ${user}, ${targetType}, ${targetId})`;
    };
    await tag("deals", "secondary", "memory", m1);
    await tag("deals", "secondary", "memory", m2);
    await tag("career", "primary", "branch", work);
    await tag("practice", "secondary", "sector", "cerebellum");

    const concepts = [
      { id: work, sectorId: "frontal" },
      { id: deals, sectorId: "frontal" },
      { id: golf, sectorId: "cerebellum" },
    ];
    const sectors = mergeSectors([{ id: "frontal", label: "Work-Life", kicker: "Deals and the CRM" }]);
    const stats = await loadSectorStats(sql, user, sectors, concepts);
    const by = Object.fromEntries(stats.map((s) => [s.id, s]));
    assert.deepEqual(by.frontal, {
      id: "frontal",
      description: "Deals and the CRM",
      branchCount: 2,
      memoryCount: 2,
      topTags: [
        { name: "career", tier: "primary" },
        { name: "deals", tier: "secondary" },
      ],
    });
    assert.equal(by.cerebellum!.memoryCount, 1);
    assert.deepEqual(by.cerebellum!.topTags, [{ name: "practice", tier: "secondary" }]);
    assert.equal(by.temporal!.memoryCount, 0);
  });
});
