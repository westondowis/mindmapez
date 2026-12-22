/**
 * Mind backup export and restore as plain functions over a Sql handle. backup.ts holds the server
 * functions and supplies the real database; nothing here imports it, so the restore tests run on
 * PGlite with the same SQL.
 */
import type { BackupDataset, MindBackup } from "../backup.ts";
import { normalizeSectorId } from "../brain.ts";
import type { DigestArchetype } from "../digestion/detect.ts";
import { prepareDatasetRestore, restoreDatasetCore, type RestoreDatasetInput, type SourceFormat } from "../digestion/store.ts";
import type { JsonObject, ViewerType } from "../digestion/viewer-types.ts";
import type { Sql, TxRunner } from "../sql-template.ts";

type SettingsRow = {
  display_name: string | null;
  age: number | null;
  onboarded: boolean;
  plan: string;
  brain_sectors_json: string | null;
};

type ConceptDump = {
  access_policy: string;
  voice_pinned: boolean;
  id: string;
  name: string;
  kind: string;
  icon: string | null;
  emoji: string | null;
  color: string | null;
  position_x: number | null;
  position_y: number | null;
  parent_id: string | null;
  sector_id: string | null;
  description: string;
  created_at: string;
  updated_at: string;
};

type MemoryDump = {
  access_policy: string;
  id: string;
  title: string;
  body: string;
  memory_type: string;
  emotion: string | null;
  importance: number;
  ai_impact: string;
  ai_summary: string | null;
  transcript: string | null;
  media_url: string | null;
  media_mime: string | null;
  media_name: string | null;
  node_kind: string;
  tags_json: string;
  access_count: number;
  position_x: number | null;
  position_y: number | null;
  emoji: string | null;
  color: string | null;
  source_url: string | null;
  source_kind: string | null;
  created_at: string;
  updated_at: string;
  viewer_type: string | null;
  extracted_metadata_json: JsonObject | string | null;
  artifact_state_json: JsonObject | string | null;
  thumb_data_url: string | null;
};

export type RestoreResult = { datasetsRestored: number; datasetsSkipped: number };

type DatasetPlan = {
  restorable: BackupDataset[];
  skipped: { sourceFilename: string; reason: string }[];
};

function jsonCol(v: JsonObject | string | null): JsonObject | null {
  if (v == null) return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v) as JsonObject;
  } catch {
    return null;
  }
}

/** A restored dataset gets a fresh id and its own metadata entry, so the old id never comes along. */
function metadataWithoutDatasetId(meta: JsonObject | null): JsonObject {
  const next: JsonObject = { ...(meta ?? {}) };
  delete next.datasetId;
  return next;
}

function toRestoreInput(d: BackupDataset): RestoreDatasetInput {
  return {
    memoryId: d.memoryId,
    archetype: d.archetype as DigestArchetype,
    sourceFilename: d.sourceFilename,
    sourceFormat: d.sourceFormat as SourceFormat,
    schema: d.schema,
    rows: d.rows,
  };
}

/**
 * Decides which backed-up datasets can be written. Pure: no database access. A dataset that cannot
 * be stored is counted as skipped here, before the restore opens its transaction.
 */
export function planDatasets(datasets: BackupDataset[]): DatasetPlan {
  const plan: DatasetPlan = { restorable: [], skipped: [] };
  const memoriesWithDataset = new Set<string>();
  for (const d of datasets) {
    const skip = (reason: string) => plan.skipped.push({ sourceFilename: d.sourceFilename, reason });
    if (!d.memoryId) {
      skip("its memory is not in this backup");
      continue;
    }
    if (memoriesWithDataset.has(d.memoryId)) {
      skip("its memory already has a dataset");
      continue;
    }
    try {
      prepareDatasetRestore(toRestoreInput(d));
    } catch (err) {
      skip(err instanceof Error ? err.message : "the dataset is invalid");
      continue;
    }
    memoriesWithDataset.add(d.memoryId);
    plan.restorable.push(d);
  }
  return plan;
}

/** Fresh ids for everything the backup creates. Old ids never reach the database. */
function remapIds(backup: MindBackup, newId: () => string) {
  const conceptMap = new Map<string, string>();
  const memoryMap = new Map<string, string>();
  for (const c of backup.concepts) conceptMap.set(c.id, newId());
  for (const m of backup.memories) memoryMap.set(m.id, newId());
  const mapRef = (type: string, id: string) => {
    if (type === "concept") return conceptMap.get(id) ?? null;
    if (type === "memory") return memoryMap.get(id) ?? null;
    return null;
  };
  return {
    concepts: backup.concepts.map((c) => ({
      ...c,
      id: conceptMap.get(c.id)!,
      parentId: c.parentId && conceptMap.has(c.parentId) ? conceptMap.get(c.parentId)! : null,
    })),
    memories: backup.memories.map((m) => ({ ...m, id: memoryMap.get(m.id)! })),
    memoryConcepts: backup.memoryConcepts
      .map((l) => ({
        memoryId: memoryMap.get(l.memoryId) ?? "",
        conceptId: conceptMap.get(l.conceptId) ?? "",
      }))
      .filter((l) => l.memoryId && l.conceptId),
    connections: backup.connections
      .map((c) => {
        const sourceId = mapRef(c.sourceType, c.sourceId);
        const targetId = mapRef(c.targetType, c.targetId);
        if (!sourceId || !targetId) return null;
        return { ...c, id: newId(), sourceId, targetId };
      })
      .filter((c): c is NonNullable<typeof c> => Boolean(c)),
    assistantMessages: backup.assistantMessages.map((m) => ({ ...m, id: newId() })),
    datasets: backup.datasets.map((d) => ({ ...d, memoryId: memoryMap.get(d.memoryId) ?? "" })),
  };
}

async function ensureSettingsRow(sql: Sql, userId: string) {
  await sql`insert into user_settings (user_id, plan, seeded, onboarded) values (${userId}, 'free', false, false) on conflict do nothing`;
}

async function wipeUserMind(sql: Sql, userId: string) {
  await sql`delete from account_drafts where user_id = ${userId}`;
  await sql`delete from assistant_messages where user_id = ${userId}`;
  await sql`delete from connections where user_id = ${userId}`;
  await sql`delete from memory_concepts where user_id = ${userId}`;
  await sql`delete from memories where user_id = ${userId}`;
  await sql`delete from concepts where user_id = ${userId}`;
}

export async function exportMindCore(sql: Sql, userId: string): Promise<MindBackup> {
  await ensureSettingsRow(sql, userId);
  const settings = await sql<SettingsRow>`
    select display_name, age, onboarded, plan, brain_sectors_json
    from user_settings where user_id = ${userId}
  `;
  const concepts = await sql<ConceptDump>`
    select access_policy, voice_pinned, id, name, kind, icon, emoji, color, position_x, position_y, parent_id, sector_id,
           description, created_at, updated_at
    from concepts where user_id = ${userId}
  `;
  const memories = await sql<MemoryDump>`
    select access_policy, id, title, body, memory_type, emotion, importance, ai_impact, ai_summary, transcript,
           media_url, media_mime, media_name, node_kind, tags_json, access_count, position_x, position_y,
           emoji, color, source_url, source_kind, created_at, updated_at,
           viewer_type, extracted_metadata_json, artifact_state_json, thumb_data_url
    from memories where user_id = ${userId}
  `;
  const datasetRows = await sql<{ id: string; memory_id: string; archetype: string; source_filename: string; source_format: string; schema_json: JsonObject | string }>`
    select id, memory_id, archetype, source_filename, source_format, schema_json
    from digested_datasets where user_id = ${userId} and status = 'ready'
  `;
  const notReady = await sql<{ n: number }>`
    select count(*)::int as n from digested_datasets where user_id = ${userId} and status <> 'ready'
  `;
  const datasets: BackupDataset[] = [];
  for (const d of datasetRows) {
    const rows = await sql<{ canonical_json: JsonObject; custom_fields_json: JsonObject }>`
      select canonical_json, custom_fields_json from digested_rows
      where dataset_id = ${d.id} and user_id = ${userId} order by row_index
    `;
    datasets.push({
      memoryId: d.memory_id,
      archetype: d.archetype,
      sourceFilename: d.source_filename,
      sourceFormat: d.source_format,
      schema: jsonCol(d.schema_json) ?? {},
      rows: rows.map((r) => ({ canonical: jsonCol(r.canonical_json) ?? {}, custom: jsonCol(r.custom_fields_json) ?? {} })),
    });
  }
  const links = await sql<{ memory_id: string; concept_id: string }>`
    select memory_id, concept_id from memory_concepts where user_id = ${userId}
  `;
  const connections = await sql<{
    id: string;
    source_type: string;
    source_id: string;
    target_type: string;
    target_id: string;
    strength: number;
    reason: string | null;
    status: string;
    created_at: string;
  }>`
    select id, source_type, source_id, target_type, target_id, strength, reason, status, created_at
    from connections where user_id = ${userId}
  `;
  const assistant = await sql<{ id: string; role: string; content: string; created_at: string }>`
    select id, role, content, created_at from assistant_messages where user_id = ${userId}
    order by created_at
  `;
  const drafts = await sql<{ capture_json: string | null }>`
    select capture_json from account_drafts where user_id = ${userId}
  `;
  let draftJson: string | null = drafts[0]?.capture_json ?? null;
  if (draftJson === "") draftJson = null;
  const s = settings[0];
  return {
    format: "mindmesh-backup",
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: {
      displayName: s?.display_name?.trim() || "",
      age: s?.age ?? null,
      onboarded: Boolean(s?.onboarded),
      plan: s?.plan === "pro" ? "pro" : "free",
      brainSectorsJson: s?.brain_sectors_json ?? null,
    },
    concepts: concepts.map((c) => ({
      id: c.id,
      name: c.name,
      accessPolicy: c.access_policy,
      voicePinned: c.voice_pinned,
      kind: c.kind,
      icon: c.icon,
      emoji: c.emoji,
      color: c.color,
      positionX: c.position_x,
      positionY: c.position_y,
      parentId: c.parent_id,
      sectorId: c.sector_id,
      description: c.description ?? "",
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    })),
    memories: memories.map((m) => {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(m.tags_json || "[]") as unknown;
        tags = Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        tags = [];
      }
      return {
        id: m.id,
        title: m.title,
        accessPolicy: m.access_policy,
        body: m.body,
        memoryType: m.memory_type,
        emotion: m.emotion,
        importance: m.importance,
        aiImpact: m.ai_impact,
        aiSummary: m.ai_summary,
        transcript: m.transcript,
        mediaUrl: m.media_url,
        mediaMime: m.media_mime,
        mediaName: m.media_name,
        nodeKind: m.node_kind,
        tags,
        accessCount: m.access_count,
        positionX: m.position_x,
        positionY: m.position_y,
        emoji: m.emoji,
        color: m.color,
        sourceUrl: m.source_url,
        sourceKind: m.source_kind,
        createdAt: m.created_at,
        updatedAt: m.updated_at,
        viewerType: (m.viewer_type ?? "plain") as ViewerType,
        extractedMetadata: jsonCol(m.extracted_metadata_json),
        artifactState: jsonCol(m.artifact_state_json),
        thumbDataUrl: m.thumb_data_url,
      };
    }),
    memoryConcepts: links.map((l) => ({ memoryId: l.memory_id, conceptId: l.concept_id })),
    connections: connections.map((c) => ({
      id: c.id,
      sourceType: c.source_type,
      sourceId: c.source_id,
      targetType: c.target_type,
      targetId: c.target_id,
      strength: c.strength,
      reason: c.reason,
      status: c.status,
      createdAt: c.created_at,
    })),
    assistantMessages: assistant.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.created_at,
    })),
    datasets,
    datasetsNotReady: notReady[0]?.n ?? 0,
    draftJson,
  };
}

/**
 * Replaces the user's mind with the backup. Everything that touches the database runs inside the
 * one transaction `transaction` provides, helpers included, so any failed write rolls back the
 * deletes and every insert before it. The error is rethrown: a restore either completes or changes
 * nothing. Datasets that cannot be stored are skipped and counted before the transaction opens.
 * The account plan is never read from the backup.
 */
export async function restoreMindCore(transaction: TxRunner, userId: string, backup: MindBackup, newId: () => string): Promise<RestoreResult> {
  const remapped = remapIds(backup, newId);
  const plan = planDatasets(remapped.datasets);

  return transaction(async (sql) => {
    await ensureSettingsRow(sql, userId);
    await wipeUserMind(sql, userId);

    for (const c of remapped.concepts) {
      await sql`
        insert into concepts (
          access_policy, voice_pinned, id, user_id, name, kind, icon, emoji, color, position_x, position_y,
          parent_id, sector_id, description, created_at, updated_at
        ) values (
          ${c.accessPolicy ?? "allow"}, ${c.voicePinned ?? false}, ${c.id}, ${userId}, ${c.name}, ${c.kind}, ${c.icon}, ${c.emoji}, ${c.color},
          ${c.positionX}, ${c.positionY}, ${c.parentId}, ${normalizeSectorId(c.sectorId) || "frontal"}, ${c.description},
          ${c.createdAt}, ${c.updatedAt}
        )
      `;
    }

    for (const m of remapped.memories) {
      await sql`
        insert into memories (
          access_policy, id, user_id, title, body, memory_type, emotion, importance, ai_impact, ai_summary,
          transcript, media_url, media_mime, media_name, node_kind, tags_json, access_count,
          position_x, position_y, emoji, color, source_url, source_kind, created_at, updated_at,
          viewer_type, extracted_metadata_json, artifact_state_json, thumb_data_url
        ) values (
          ${m.accessPolicy ?? "allow"}, ${m.id}, ${userId}, ${m.title}, ${m.body}, ${m.memoryType}, ${m.emotion},
          ${m.importance}, ${m.aiImpact}, ${m.aiSummary}, ${m.transcript}, ${m.mediaUrl},
          ${m.mediaMime}, ${m.mediaName}, ${m.nodeKind}, ${JSON.stringify(m.tags)}, ${m.accessCount},
          ${m.positionX}, ${m.positionY}, ${m.emoji}, ${m.color}, ${m.sourceUrl}, ${m.sourceKind},
          ${m.createdAt}, ${m.updatedAt},
          ${m.viewerType}, ${JSON.stringify(metadataWithoutDatasetId(m.extractedMetadata))}::jsonb,
          ${JSON.stringify(m.artifactState ?? {})}::jsonb, ${m.thumbDataUrl}
        )
      `;
    }

    for (const d of plan.restorable) {
      const datasetId = await restoreDatasetCore(sql, userId, toRestoreInput(d), newId);
      await sql`
        update memories
        set extracted_metadata_json = coalesce(extracted_metadata_json, '{}'::jsonb) || ${JSON.stringify({ datasetId })}::jsonb
        where id = ${d.memoryId} and user_id = ${userId}
      `;
    }

    for (const l of remapped.memoryConcepts) {
      await sql`
        insert into memory_concepts (user_id, memory_id, concept_id)
        values (${userId}, ${l.memoryId}, ${l.conceptId})
        on conflict do nothing
      `;
    }

    for (const c of remapped.connections) {
      await sql`
        insert into connections (
          id, user_id, source_type, source_id, target_type, target_id, strength, reason, status, created_at
        ) values (
          ${c.id}, ${userId}, ${c.sourceType}, ${c.sourceId}, ${c.targetType}, ${c.targetId},
          ${c.strength}, ${c.reason}, ${c.status}, ${c.createdAt}
        )
      `;
    }

    for (const m of remapped.assistantMessages) {
      await sql`
        insert into assistant_messages (id, user_id, role, content, created_at)
        values (${m.id}, ${userId}, ${m.role}, ${m.content}, ${m.createdAt})
      `;
    }

    if (backup.draftJson) {
      const json = backup.draftJson;
      await sql`
        insert into account_drafts (user_id, capture_json, updated_at)
        values (${userId}, ${json}, now())
        on conflict (user_id) do update set capture_json = ${json}, updated_at = now()
      `;
    }

    // Plan is deliberately absent: entitlements are not carried in uploaded files.
    const s = backup.settings;
    await sql`
      update user_settings
      set display_name = ${s.displayName || null},
          age = ${s.age},
          onboarded = ${true},
          brain_sectors_json = ${s.brainSectorsJson},
          seeded = ${true},
          last_saved_at = now()
      where user_id = ${userId}
    `;

    return { datasetsRestored: plan.restorable.length, datasetsSkipped: plan.skipped.length };
  });
}
