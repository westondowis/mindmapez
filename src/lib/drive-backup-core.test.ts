import { test } from "node:test";
import assert from "node:assert/strict";
import { backupFileName, isMindBackupName, parseBackupList } from "./drive-backup-core.ts";

test("timestamped copy names use UTC and sort-friendly digits", () => {
  assert.equal(backupFileName(new Date("2026-12-19T21:32:05Z")), "MindMesh-2026-12-19-213205.json");
  assert.equal(backupFileName(new Date("2026-01-02T03:04:05Z")), "MindMesh-2026-01-02-030405.json");
});

test("only MindMesh backup names are accepted", () => {
  assert.equal(isMindBackupName("MindMesh.json"), true);
  assert.equal(isMindBackupName("MindMesh-2026-12-19-213205.json"), true);
  assert.equal(isMindBackupName("Taxes 2026.json"), false);
  assert.equal(isMindBackupName("MindMesh-notes.txt"), false);
});

test("parses the common connector shapes and keeps only backups, newest first", () => {
  const data = {
    files: [
      { id: "a", name: "MindMesh-2026-12-01-100000.json", modifiedTime: "2026-12-01T10:00:00Z" },
      { id: "b", name: "Unrelated.json", modifiedTime: "2026-12-30T10:00:00Z" },
      { id: "c", name: "MindMesh.json", modifiedTime: "2026-12-19T21:00:00Z" },
    ],
  };
  assert.deepEqual(
    parseBackupList(data).map((e) => e.id),
    ["c", "a"],
  );
});

test("drops duplicates, entries without an id, and handles a bare array", () => {
  const bare = [
    { file_id: "x", title: "MindMesh.json" },
    { file_id: "x", title: "MindMesh.json" },
    { title: "MindMesh.json" },
  ];
  const out = parseBackupList(bare);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "x");
  assert.deepEqual(parseBackupList(null), []);
  assert.deepEqual(parseBackupList({ files: "nope" }), []);
});
