/** Pure helpers for the external-AI "Add Memory" flow: prompt, parser, and branch matcher. No server/DOM imports. */

export type ExtSector = { id: string; anatomy: string; label: string };
export type ExtConcept = { id: string; name: string; parentId: string | null; sectorId: string; description?: string | null };

export type ExternalItem = {
  title: string;
  summary: string;
  body: string;
  keyPoints: string[];
  tags: string[];
  suggestedSector: string;
  suggestedBranchPath: string;
};

export type ExtAction = "memory" | "branch" | "sub-branch";
export type Resolved = {
  action: ExtAction;
  conceptId: string | null;
  conceptName: string | null;
  suggestedName: string | null;
  sectorId: string | null;
  path: string;
};

export const MAX_EXTERNAL_ITEMS = 20;

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "about", "this", "that", "is", "are", "it", "as", "at", "by", "from", "new", "general", "misc", "notes", "note"]);

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const words = (s: string) => norm(s).split(" ").filter((w) => w && !STOP.has(w));
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** The one-click prompt, listing the user's real sector names so external AIs return matching paths. */
export function buildExtractorPrompt(sectors: readonly ExtSector[]): string {
  const names = sectors.map((s) => (s.label && s.label !== s.anatomy ? `${s.anatomy} (${s.label})` : s.anatomy)).join(" | ");
  return [
    "Extract the key insights, decisions, frameworks, and actionable takeaways from our conversation into a structured MindMeld Memory payload. Return ONLY a valid JSON block wrapped in ```json fences using this exact schema (split into multiple items in the \"items\" array if we covered distinct topics):",
    "{",
    '  "format": "mindmeld-memory",',
    '  "items": [',
    "    {",
    '      "title": "Concise, specific title (under 75 chars)",',
    '      "summary": "1-2 sentence executive takeaway",',
    '      "body": "Detailed, self-contained note with full context, numbers, and examples",',
    '      "keyPoints": ["Actionable takeaway 1", "Actionable takeaway 2"],',
    '      "tags": ["3 to 6 durable topic keywords, no filler words"],',
    `      "suggestedSector": "${names || "Frontal lobe | Parietal lobe | Temporal lobe | Occipital lobe | Cerebellum | Brain stem"}",`,
    '      "suggestedBranchPath": "Sector > Branch > Sub-branch"',
    "    }",
    "  ]",
    "}",
  ].join("\n");
}

function balancedObjects(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (ch === "\\") j++;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** Pull validated items from a `mindmeld-memory` JSON block (fenced or bare). Returns null when none is found. */
export function extractExternalItems(text: string): ExternalItem[] | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1] ?? "");
  candidates.push(...balancedObjects(text));
  for (const c of candidates) {
    let v: unknown;
    try {
      v = JSON.parse(c.trim());
    } catch {
      continue;
    }
    const obj = v as { format?: unknown; items?: unknown };
    if (!obj || typeof obj !== "object" || !Array.isArray(obj.items)) continue;
    const items: ExternalItem[] = [];
    for (const raw of obj.items.slice(0, MAX_EXTERNAL_ITEMS)) {
      const r = raw as Record<string, unknown>;
      if (!r || typeof r !== "object") continue;
      const body = typeof r.body === "string" ? r.body.trim().slice(0, 8000) : "";
      const summary = clip(r.summary, 600);
      const title = clip(r.title, 120);
      if (!body && !summary && !title) continue;
      const list = (x: unknown, n: number, len: number) =>
        Array.isArray(x) ? x.map((k) => clip(k, len)).filter(Boolean).slice(0, n) : [];
      items.push({
        title,
        summary,
        body: body || summary || title,
        keyPoints: list(r.keyPoints, 8, 300),
        tags: list(r.tags, 8, 40),
        suggestedSector: clip(r.suggestedSector, 80),
        suggestedBranchPath: clip(r.suggestedBranchPath, 240),
      });
    }
    if (items.length) return items;
  }
  return null;
}

function matchSector(text: string, sectors: readonly ExtSector[]): string | null {
  const n = norm(text);
  if (!n) return null;
  for (const s of sectors) {
    if (n === norm(s.label) || n === norm(s.anatomy)) return s.id;
  }
  for (const s of sectors) {
    const a = norm(s.anatomy);
    const l = norm(s.label);
    if ((a && (n.includes(a) || a.includes(n))) || (l && (n.includes(l) || l.includes(n)))) return s.id;
  }
  return null;
}

/** Display path ("Frontal lobe › Work-Life › Real-Estate") for every concept id. */
export function conceptPaths(concepts: ExtConcept[], sectors: readonly ExtSector[]): Map<string, string> {
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const out = new Map<string, string>();
  for (const c of concepts) {
    const segs: string[] = [];
    const seen = new Set<string>();
    for (let w: ExtConcept | undefined = c; w && !seen.has(w.id); w = w.parentId ? byId.get(w.parentId) : undefined) {
      seen.add(w.id);
      segs.unshift(w.name);
    }
    const s = sectors.find((x) => x.id === c.sectorId);
    out.set(c.id, [s ? s.label || s.anatomy : c.sectorId, ...segs].join(" › "));
  }
  return out;
}

const splitPath = (p: string) => p.split(/\s*(?:>|›|»|\/|\\|→)\s*/).map((s) => s.trim()).filter(Boolean);

function childByName(concepts: ExtConcept[], parentId: string | null, sectorId: string | null, name: string): ExtConcept | null {
  const n = norm(name);
  if (!n) return null;
  const pool = concepts.filter((c) => (c.parentId ?? null) === parentId && (parentId || !sectorId || c.sectorId === sectorId));
  return pool.find((c) => norm(c.name) === n) ?? pool.find((c) => { const cn = norm(c.name); return cn.length >= 4 && (cn.includes(n) || n.includes(cn)); }) ?? null;
}

/** Decide where one external item should land: an existing branch, a sub-branch under one, or a new top-level branch. */
export function resolveDestination(item: ExternalItem, sectors: readonly ExtSector[], concepts: ExtConcept[]): Resolved {
  const segs = splitPath(item.suggestedBranchPath);
  let sectorId = segs[0] ? matchSector(segs[0], sectors) : null;
  if (sectorId) segs.shift();
  else sectorId = matchSector(item.suggestedSector, sectors);

  let current: ExtConcept | null = null;
  let matched = 0;
  for (const seg of segs) {
    const next = childByName(concepts, current?.id ?? null, sectorId, seg);
    if (!next) break;
    current = next;
    matched += 1;
    if (!sectorId) sectorId = next.sectorId;
  }
  const paths = conceptPaths(concepts, sectors);
  const pathOf = (c: ExtConcept | null) => (c ? paths.get(c.id) ?? c.name : "");

  if (current && matched === segs.length) {
    return { action: "memory", conceptId: current.id, conceptName: current.name, suggestedName: null, sectorId: current.sectorId, path: pathOf(current) };
  }
  if (current) {
    return { action: "sub-branch", conceptId: current.id, conceptName: current.name, suggestedName: segs[matched]!.slice(0, 80), sectorId: current.sectorId, path: pathOf(current) };
  }

  // No path match: look for a branch whose name appears in the tags or title, within the sector when known.
  const probe = new Set([...item.tags.map(norm), ...words(item.title)]);
  const pool = concepts.filter((c) => !sectorId || c.sectorId === sectorId);
  let best: ExtConcept | null = null;
  let bestScore = 0;
  for (const c of pool) {
    const cn = norm(c.name);
    if (!cn) continue;
    let score = 0;
    if (probe.has(cn)) score = 3;
    else {
      const cw = words(c.name);
      const hit = cw.filter((w) => probe.has(w)).length;
      if (cw.length && hit === cw.length) score = 2;
    }
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (best && bestScore >= 2) {
    return { action: "memory", conceptId: best.id, conceptName: best.name, suggestedName: null, sectorId: best.sectorId, path: pathOf(best) };
  }

  const first = segs[0] || item.tags[0] || words(item.title)[0] || "New branch";
  const name = (first.charAt(0).toUpperCase() + first.slice(1)).slice(0, 80);
  return { action: "branch", conceptId: null, conceptName: null, suggestedName: name, sectorId, path: item.suggestedBranchPath };
}
