/**
 * Backup export/restore against a disposable in-memory PGlite. Failure cases inject an error into
 * the restore's own transaction and check that the user's original rows come back unchanged.
 */
import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { addBranch, openTestDb, tid, type TestDb } from "../connectors/test-harness.ts";
import { restoreDatasetCore } from "../digestion/store.ts";
import { makeSql, type Sql, type TxRunner } from "../sql-template.ts";
import { exportMindCore, restoreMindCore } from "./backup-core.ts";

const CONTACTS_SCHEMA = {
  version: 1,
  archetype: "contacts_crm",
  confidence: 0.9,
  scores: {},
  columns: [
    { key: "Name", header: "Name", type: "text", fill: 1, canonical: "name" },
    { key: "Phone", header: "Phone", type: "phone", fill: 1, canonical: "phones" },
    { key: "Notes2", header: "Notes2", type: "text", fill: 1 },
  ],
  canonicalMap: { Name: "name", Phone: "phones" },
  customKeys: ["Notes2"],
};

const THREE_ROWS = Array.from({ length: 3 }, (_, i) => ({
  canonical: { name: `Person ${i}`, phones: [`+1555000${String(i).padStart(4, "0")}`] },
  custom: { Notes2: `note ${i}` },
}));

let seq = 0;
/** Ids are unique across the whole file, so tests never collide inside the shared database. */
const newId = () => `new-${++seq}`;

/** A transaction whose statements fail when their SQL text matches `pattern`. */
function failingTransaction(db: TestDb, pattern: RegExp): TxRunner {
  return (fn) =>
    db.pg.transaction((tx) =>
      fn(
        makeSql(async <T>(text: string, params: unknown[]) => {
          if (pattern.test(text)) throw new Error(`injected failure matching ${pattern}`);
          return (await tx.query<T>(text, params)).rows;
        }),
      ),
    );
}

/** One user with a branch, a dataset memory and three dataset rows. Returns the dataset's id. */
async function seedMind(db: TestDb, userId: string) {
  await db.sql`insert into user_settings (user_id, plan, display_name, onboarded, seeded) values (${userId}, 'free', 'Ada', true, true)`;
  const branchId = await addBranch(db.sql, userId, "Leads");
  const memoryId = tid("lead-list");
  const datasetId = tid("old-dataset");
  await db.sql`
    insert into memories (id, user_id, title, body, memory_type, viewer_type, extracted_metadata_json)
    values (${memoryId}, ${userId}, 'Leads', '', 'dataset', 'dataset', ${JSON.stringify({ v: "contacts_crm", datasetId })}::jsonb)
  `;
  await db.sql`insert into memory_concepts (user_id, memory_id, concept_id) values (${userId}, ${memoryId}, ${branchId})`;
  await restoreDatasetCore(db.sql, userId, { memoryId, archetype: "contacts_crm", sourceFilename: "leads.csv", sourceFormat: "csv", schema: CONTACTS_SCHEMA, rows: THREE_ROWS }, () => datasetId);
  return { datasetId };
}

/** Everything a restore could touch, with ids, so a replaced row is visible as a difference. */
async function snapshot(sql: Sql, userId: string) {
  return {
    settings: await sql`select plan, display_name, onboarded, seeded from user_settings where user_id = ${userId}`,
    concepts: await sql`select id, name from concepts where user_id = ${userId} order by id`,
    memories: await sql`select id, title, memory_type, extracted_metadata_json from memories where user_id = ${userId} order by id`,
    datasets: await sql`select id, memory_id, status, row_count from digested_datasets where user_id = ${userId} order by id`,
    rows: await sql`select dataset_id, row_index from digested_rows where user_id = ${userId} order by dataset_id, row_index`,
  };
}

describe("backup restore", () => {
  let db: TestDb;

  before(async () => {
    db = await openTestDb();
    await db.migrate();
  });

  test("a successful restore rebuilds the mind and points the dataset memory at the new dataset id", async () => {
    const u = "user-success";
    const { datasetId: oldDatasetId } = await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    assert.equal(backup.datasets.length, 1);

    const result = await restoreMindCore(db.transaction, u, backup, newId);
    assert.deepEqual(result, { datasetsRestored: 1, datasetsSkipped: 0 });

    const datasets = await db.sql<{ id: string; memory_id: string; status: string; row_count: number }>`
      select id, memory_id, status, row_count from digested_datasets where user_id = ${u}
    `;
    assert.equal(datasets.length, 1);
    assert.notEqual(datasets[0].id, oldDatasetId, "the restored dataset gets a new id");
    assert.equal(datasets[0].status, "ready");
    assert.equal(datasets[0].row_count, 3);

    const memories = await db.sql<{ id: string; extracted_metadata_json: { datasetId?: string; v?: string } }>`
      select id, extracted_metadata_json from memories where user_id = ${u} and memory_type = 'dataset'
    `;
    assert.equal(memories.length, 1);
    assert.equal(memories[0].id, datasets[0].memory_id, "the dataset belongs to the restored memory");
    assert.equal(memories[0].extracted_metadata_json.datasetId, datasets[0].id, "metadata carries the new dataset id");
    assert.equal(memories[0].extracted_metadata_json.v, "contacts_crm");

    const counts = await db.sql<{ concepts: number; links: number; rows: number }>`
      select
        (select count(*)::int from concepts where user_id = ${u}) as concepts,
        (select count(*)::int from memory_concepts where user_id = ${u}) as links,
        (select count(*)::int from digested_rows where user_id = ${u}) as rows
    `;
    assert.deepEqual(counts[0], { concepts: 1, links: 1, rows: 3 });
  });

  test("a failure after the old data is deleted leaves the original mind unchanged", async () => {
    const u = "user-rollback-wipe";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    const before = await snapshot(db.sql, u);

    await assert.rejects(restoreMindCore(failingTransaction(db, /insert into concepts/), u, backup, newId), /injected failure/);

    assert.deepEqual(await snapshot(db.sql, u), before);
  });

  test("a failure while inserting dataset rows rolls back the memories and the original dataset", async () => {
    const u = "user-rollback-rows";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    const before = await snapshot(db.sql, u);
    assert.equal(before.datasets.length, 1);
    assert.equal(before.rows.length, 3);

    await assert.rejects(restoreMindCore(failingTransaction(db, /insert into digested_rows/), u, backup, newId), /injected failure/);

    const after = await snapshot(db.sql, u);
    assert.deepEqual(after, before);
    assert.equal(after.datasets.length, 1, "the original dataset survives");
    assert.equal(after.rows.length, 3, "no partial rows from the failed restore");
  });

  test("a dataset that fails validation is skipped, writes nothing, and drops its stale dataset id", async () => {
    const u = "user-skip-invalid";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    backup.datasets[0].archetype = "not_a_real_archetype" as never;

    const result = await restoreMindCore(db.transaction, u, backup, newId);
    assert.deepEqual(result, { datasetsRestored: 0, datasetsSkipped: 1 });

    const datasets = await db.sql<{ n: number }>`select count(*)::int as n from digested_datasets where user_id = ${u}`;
    const rows = await db.sql<{ n: number }>`select count(*)::int as n from digested_rows where user_id = ${u}`;
    assert.equal(datasets[0].n, 0, "no dataset row, not even an ingesting one");
    assert.equal(rows[0].n, 0, "no partial rows");

    const memories = await db.sql<{ extracted_metadata_json: { datasetId?: string; v?: string } }>`
      select extracted_metadata_json from memories where user_id = ${u} and memory_type = 'dataset'
    `;
    assert.equal(memories.length, 1, "the memory itself is still restored");
    assert.equal("datasetId" in memories[0].extracted_metadata_json, false, "no stale dataset id is left behind");
  });

  test("a dataset with no rows is skipped instead of being written as a failed ingest", async () => {
    const u = "user-skip-empty";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    backup.datasets[0].rows = [];

    const result = await restoreMindCore(db.transaction, u, backup, newId);
    assert.deepEqual(result, { datasetsRestored: 0, datasetsSkipped: 1 });
    const datasets = await db.sql<{ n: number }>`select count(*)::int as n from digested_datasets where user_id = ${u}`;
    assert.equal(datasets[0].n, 0);
  });

  test("a dataset whose memory is missing from the backup is skipped, not allowed to roll back the restore", async () => {
    const u = "user-orphan-dataset";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    backup.datasets[0].memoryId = "memory-not-in-this-backup";

    const result = await restoreMindCore(db.transaction, u, backup, newId);
    assert.deepEqual(result, { datasetsRestored: 0, datasetsSkipped: 1 });
    const concepts = await db.sql<{ n: number }>`select count(*)::int as n from concepts where user_id = ${u}`;
    assert.equal(concepts[0].n, 1, "the rest of the restore still completed");
  });

  test("restoring a backup never changes the account plan", async () => {
    const u = "user-plan";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    backup.settings.plan = "pro";

    await restoreMindCore(db.transaction, u, backup, newId);

    const settings = await db.sql<{ plan: string }>`select plan from user_settings where user_id = ${u}`;
    assert.equal(settings[0].plan, "free");
  });

  test("a memory without extracted or artifact metadata (v1 backup) restores instead of violating NOT NULL", async () => {
    const u = "user-v1";
    await seedMind(db, u);
    const backup = await exportMindCore(db.sql, u);
    backup.memories = backup.memories.map((m) => ({ ...m, extractedMetadata: null, artifactState: null }));

    const result = await restoreMindCore(db.transaction, u, backup, newId);
    assert.deepEqual(result, { datasetsRestored: 1, datasetsSkipped: 0 });
  });

  test("export reports datasets that are not ready instead of dropping them silently", async () => {
    const u = "user-export-pending";
    await seedMind(db, u);
    const memoryId = tid("pending-list");
    await db.sql`insert into memories (id, user_id, title, body, memory_type, viewer_type) values (${memoryId}, ${u}, 'Pending', '', 'dataset', 'dataset')`;
    await db.sql`
      insert into digested_datasets (id, user_id, memory_id, archetype, status, source_filename, source_format, expected_rows, schema_json)
      values (${tid("pending-ds")}, ${u}, ${memoryId}, 'contacts_crm', 'ingesting', 'pending.csv', 'csv', 5, '{}'::jsonb)
    `;

    const backup = await exportMindCore(db.sql, u);
    assert.equal(backup.datasets.length, 1, "only the ready dataset is exported");
    assert.equal(backup.datasetsNotReady, 1);
  });
});
