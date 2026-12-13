import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { openTestDb, addBranch, addMemory } from "../src/lib/connectors/test-harness.ts";
import { parseMindBackup } from "../src/lib/backup.ts";
import { syncMemoryTags } from "../src/lib/tags-core.ts";
import { writeData } from "../pages/github-store.js";
import { writeGithubData } from "../src/lib/github-store.ts";

test("conflicts never reuse a newer revision", async (t) => {
  const config = { owner: "test", repo: "test", branch: "main", path: "data/app_data.json", token: "dummy" };
  const mock = t.mock.method(globalThis, "fetch", async () => new Response("conflict", { status: 409 }));
  for (const write of [writeData, writeGithubData]) {
    await assert.rejects(write(config, { backup: null }, "old"), /paused/);
  }
  assert.equal(mock.mock.calls.length, 2);
  for (const call of mock.mock.calls) assert.equal(JSON.parse(call.arguments[1].body).sha, "old");
});

test("malformed or oversized backups fail before replacement", () => {
  const base = { format: "mindmesh-backup", version: 2, concepts: [], memories: [{ id: "a" }] };
  for (const bad of [
    { concepts: null },
    { memories: [{ id: "a" }, { id: "a" }] },
    { concepts: [{ id: "a", name: "loop", parentId: "a" }] },
    { datasets: [{ memoryId: "missing", schema: {}, rows: [] }] },
    { datasets: [{ memoryId: "a", schema: {}, rows: Array(100001).fill({}) }] },
  ]) {
    assert.equal(parseMindBackup({ ...base, ...bad }).ok, false);
  }
});

// Replace only the request boundary and database connection. Run the real handlers and migrations.
test("restore, tag recovery, capture retries and older exact-title recall", async (t) => {
  const db = await openTestDb();
  t.after(() => db.pg.close());
  await db.migrate();
  globalThis.__recoveryTestDb = db;
  const stub = {
    "./ai": "export const llmChat=async()=>({ok:false}),organizeMemory=null,suggestTags=null,transcribeAudio=null;",
    "./personality": "export const noteAssistantTurn=()=>{},personalityPromptBlock=async()=>({block:null});",
    "@tanstack/react-start":
      'export function createServerFn(){return {middleware(){return this},validator(){return this},inputValidator(){return this},handler(fn){return (args={})=>fn({context:{userId:"owner"},data:args.data})}}}',
    "@/lib/auth/middleware": "export const authMiddleware={}",
    "@/lib/db":
      "export const withTransaction=globalThis.__recoveryTestDb.transaction; export const getSql=async()=>globalThis.__recoveryTestDb.sql",
  };
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (stub[specifier]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub[specifier]) };
      if (specifier.startsWith("@/"))
        return next(new URL("../src/" + specifier.slice(2) + ".ts", import.meta.url).href, ctx);
      if (specifier.startsWith(".") && !specifier.endsWith(".ts") && ctx.parentURL?.includes("/src/lib/"))
        return next(specifier + ".ts", ctx);
      return next(specifier, ctx);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.__recoveryTestDb;
  });
  const { exportMind, importMind, restorePoints, undoRestore } = await import("../src/lib/server/backup.ts");
  const branch = await addBranch(db.sql, "owner", "Holidays");
  const id = await addMemory(db.sql, "owner", "Original", [branch], { tags: ["travel"] });
  await syncMemoryTags(db.sql, "owner", id, ["travel"]);
  const original = await exportMind();
  assert.equal((await importMind({ data: { backup: original, expectedUser: "another" } })).ok, false);
  const incoming = JSON.parse(JSON.stringify(original));
  incoming.settings.plan = "pro";
  incoming.memories[0].title = "Replacement";
  incoming.tagLinks.push({ name: "holiday", tier: "primary", manual: true, target: "branch", ref: branch });
  const apply = (backup) => importMind({ data: { backup } });
  const broken = {
    ...incoming,
    datasets: [{ memoryId: id, archetype: "unknown", sourceFormat: "csv", schema: {}, rows: [] }],
  };
  assert.equal((await apply(broken)).ok, false);
  assert.equal((await exportMind()).memories[0].title, "Original");
  assert.equal((await restorePoints()).length, 0);
  const result = await apply(incoming);
  assert.equal(result.ok, true, result.error);
  const after = await exportMind();
  assert.equal(after.settings.plan, "free");
  assert.equal(after.settings.onboarded, false);
  assert.equal(after.memories[0].title, "Replacement");
  assert.notEqual(after.memories[0].id, id);
  assert.ok(after.tagLinks.some((t) => t.name === "travel" && t.ref === after.memories[0].id));
  assert.ok(after.tagLinks.some((t) => t.name === "holiday" && t.ref === after.concepts[0].id));
  assert.equal((await undoRestore({ data: (await restorePoints())[0].id })).ok, true);
  assert.equal((await exportMind()).memories[0].title, "Original");
  const { resetSampleMind } = await import("../src/lib/server/dashboard.ts");
  await resetSampleMind();
  const history = await restorePoints();
  assert.equal(history.length, 3);
  assert.equal((await undoRestore({ data: history[0].id })).ok, true);
  assert.equal((await restorePoints()).length, 3);
  const { createMemory } = await import("../src/lib/server/memories.ts");
  const data = {
    requestId: "retry",
    body: "Quartz itinerary",
    title: "Quartz itinerary",
    tags: ["travel", "itinerary"],
    memoryType: "text",
  };
  const first = await createMemory({ data });
  assert.equal(first.ok, true, first.error);
  assert.equal((await createMemory({ data })).memory.id, first.memory.id);
  assert.equal((await exportMind()).memories.length, 2);
  const { askAssistant } = await import("../src/lib/server/assistant.ts");
  for (let i = 0; i < 61; i++) await addMemory(db.sql, "owner", "Other " + i, [], { body: "quartz itinerary" });
  const answer = await askAssistant({ data: { prompt: "Quartz itinerary" } });
  assert.equal(answer.sources[0].id, first.memory.id);
});
