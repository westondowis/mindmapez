import {
  LOCAL_KEY,
  clearConfig,
  emptyEnvelope,
  loadConfig,
  readData,
  saveConfig,
  testConnection,
  writeData,
} from "./github-store.js";

const SECTORS = [
  { id: "frontal", label: "Frontal lobe", kicker: "Planning & decisions" },
  { id: "parietal", label: "Parietal lobe", kicker: "Attention & space" },
  { id: "temporal", label: "Temporal lobe", kicker: "Memory & language" },
  { id: "occipital", label: "Occipital lobe", kicker: "What you notice" },
  { id: "cerebellum", label: "Cerebellum", kicker: "Practice & timing" },
  { id: "brainstem", label: "Brain stem", kicker: "Sleep & energy" },
];

const app = document.querySelector("#app");
const statusEl = document.querySelector("#status");
let config = loadConfig();
const keyFor = (c) =>
  c ? LOCAL_KEY + ":" + JSON.stringify([c.owner.toLowerCase(), c.repo.toLowerCase(), c.branch, c.path]) : LOCAL_KEY;
let state = loadLocal(config);
let envelope = state.envelope;
let uploading = false;
let generation = 0;
let sectorId = null;
let branchId = null;
let memoryId = null;
let saveTimer = 0;

function uid() {
  return crypto.randomUUID();
}

function loadLocal(c) {
  const saved = JSON.parse(localStorage.getItem(keyFor(c)) || "null");
  if (saved?.envelope) return saved;
  return { envelope: saved || emptyEnvelope(), sha: null, pending: false, last: null };
}

function persist() {
  const key = keyFor(config);
  const existing = loadLocal(config);
  if (existing.edit && existing.edit !== state.edit && existing.pending) {
    localStorage.setItem(key + ":recovery:" + existing.edit, JSON.stringify(existing));
    download(existing.envelope, "other-tab");
  }
  state.edit = uid();
  localStorage.setItem(key, JSON.stringify(state));
}

function activate(c) {
  clearTimeout(saveTimer);
  generation++;
  config = c;
  state = loadLocal(c);
  envelope = state.envelope;
  sectorId = branchId = memoryId = null;
  render();
}

function escapeText(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function ensureBackup() {
  if (envelope.backup) return envelope.backup;
  const now = new Date().toISOString();
  envelope.backup = {
    format: "mindmesh-backup",
    version: 1,
    exportedAt: now,
    settings: {
      displayName: "Mind",
      age: null,
      onboarded: true,
      plan: "free",
      brainSectorsJson: JSON.stringify(SECTORS.map((s) => ({ id: s.id, label: s.label, kicker: s.kicker, named: true }))),
    },
    concepts: [],
    memories: [],
    memoryConcepts: [],
    connections: [],
    assistantMessages: [],
    draftJson: null,
  };
  return envelope.backup;
}

function sectorLabel(id) {
  const backup = envelope.backup;
  if (backup?.settings?.brainSectorsJson) {
    try {
      const rows = JSON.parse(backup.settings.brainSectorsJson);
      const hit = rows.find((row) => row.id === id && row.label);
      if (hit?.label) return hit.label;
    } catch {
      /* ignore */
    }
  }
  return SECTORS.find((s) => s.id === id)?.label || id;
}

function branchesIn(id) {
  return (envelope.backup?.concepts || []).filter((c) => (c.sectorId || "frontal") === id && !c.parentId);
}

function childrenOf(id) {
  return (envelope.backup?.concepts || []).filter((c) => c.parentId === id);
}

function memoriesOf(id) {
  const links = new Set((envelope.backup?.memoryConcepts || []).filter((l) => l.conceptId === id).map((l) => l.memoryId));
  return (envelope.backup?.memories || []).filter((m) => links.has(m.id));
}

function setStatus(text) {
  statusEl.textContent = text;
}

function scheduleSave() {
  generation++;
  envelope.updatedAt = new Date().toISOString();
  state.pending = !!config;
  try {
    persist();
  } catch {
    setStatus("Storage full. Download your copy before leaving.");
    return;
  }
  setStatus(config ? "Saved locally. Upload pending." : "Saved on this device.");
  clearTimeout(saveTimer);
  if (config) saveTimer = setTimeout(push, 1200);
}

async function push() {
  if (!config || uploading || !state.pending) return;
  const current = state,
    start = generation;
  uploading = true;
  try {
    const saved = await writeData(config, envelope, current.sha);
    if (state !== current) return;
    state.sha = saved.sha;
    state.last = new Date().toLocaleString();
    state.pending = generation !== start;
    persist();
    setStatus(state.pending ? "Newer edits pending." : "Last upload " + state.last);
    if (state.pending) saveTimer = setTimeout(push, 300);
  } catch (err) {
    if (state === current) setStatus("Upload pending. " + err.message + " Use Sync to review.");
  } finally {
    uploading = false;
  }
}

function download(copy, label) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(copy.backup ?? copy, null, 2)], { type: "application/json" }));
  a.download = "mindmesh-" + label + "-" + Date.now() + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function sync(interactive = false) {
  if (!config || uploading) return;
  const start = generation;
  try {
    const file = await readData(config);
    if (start !== generation || uploading) return;
    if (state.pending && file.sha === state.sha) return push();
    if (state.pending || (envelope.backup && !file.envelope.backup)) {
      setStatus("Copies differ. Your device copy is safe. Choose Sync to resolve.");
      if (!interactive) return;
      const choice = prompt(
        "Type LOCAL to upload this device copy or REMOTE to load GitHub. The replaced copy will download first. Cancel keeps both.",
      );
      if (choice === "LOCAL") {
        download(file.envelope, "remote");
        state.sha = file.sha;
        state.pending = true;
        persist();
        return push();
      }
      if (choice !== "REMOTE") return;
      download(envelope, "device");
    }
    const latestLocal = loadLocal(config);
    if (latestLocal.pending && latestLocal.edit !== state.edit) {
      setStatus("Another tab has pending edits. Reload to see them.");
      return;
    }
    state.sha = file.sha;
    state.pending = false;
    state.envelope = envelope = file.envelope;
    generation++;
    persist();
    sectorId = branchId = memoryId = null;
    render();
    setStatus("Connected to " + config.owner + "/" + config.repo + (state.last ? " · Last upload " + state.last : ""));
    return true;
  } catch (err) {
    setStatus("Using device copy. " + err.message);
  }
}

document.querySelector("#download").onclick = () => download(envelope, "device");
document.querySelector("#sync").onclick = () => (config ? sync(true) : document.querySelector("#open-settings").click());
window.addEventListener("online", () => {
  if (state.pending) void sync();
});

function addBranch(parentId) {
  const name = window.prompt(parentId ? "Sub-branch name" : "Branch name");
  if (!name?.trim() || !sectorId) return;
  const backup = ensureBackup();
  const now = new Date().toISOString();
  backup.concepts.push({
    id: uid(),
    name: name.trim(),
    kind: "theme",
    icon: null,
    emoji: "✦",
    color: null,
    positionX: null,
    positionY: null,
    parentId: parentId || null,
    sectorId,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  scheduleSave();
  render();
}

function addNote() {
  if (!branchId) return;
  const title = document.querySelector("#note-title").value.trim();
  const body = document.querySelector("#note-body").value.trim();
  if (!title && !body) return;
  const backup = ensureBackup();
  const now = new Date().toISOString();
  const id = uid();
  backup.memories.push({
    id,
    title: title || body.slice(0, 80),
    body: body || title,
    memoryType: "text",
    emotion: null,
    importance: 3,
    aiImpact: "medium",
    aiSummary: null,
    transcript: null,
    mediaUrl: null,
    mediaMime: null,
    mediaName: null,
    nodeKind: "note",
    tags: [],
    accessCount: 0,
    positionX: null,
    positionY: null,
    emoji: null,
    color: null,
    sourceUrl: null,
    sourceKind: null,
    createdAt: now,
    updatedAt: now,
  });
  backup.memoryConcepts.push({ memoryId: id, conceptId: branchId });
  memoryId = id;
  scheduleSave();
  render();
}

function render() {
  const backup = envelope.backup;
  const sector = SECTORS.find((s) => s.id === sectorId);
  const branch = (backup?.concepts || []).find((c) => c.id === branchId);
  const memories = branchId ? memoriesOf(branchId) : [];
  const active = memoryId ? memories.find((m) => m.id === memoryId) || null : null;

  app.innerHTML = `
    <p class="kicker">${sector ? escapeText(sectorLabel(sector.id)) : "Brain"}</p>
    <div class="row" style="margin:0.6rem 0 1rem">
      ${sector ? `<button type="button" id="back">Back</button>` : ""}
      ${branch ? `<button type="button" id="up">All branches</button>` : ""}
    </div>
    ${
      !sector
        ? `<div class="grid">${SECTORS.map((s) => {
            const count = (backup?.concepts || []).filter((c) => (c.sectorId || "frontal") === s.id).length;
            return `<button class="sector" data-sector="${s.id}"><span class="kicker">${s.kicker}</span><strong>${escapeText(sectorLabel(s.id))}</strong><span class="muted">${count} branches</span></button>`;
          }).join("")}</div>`
        : !branch
          ? `<div class="row" style="margin-bottom:0.8rem"><button class="primary" id="add-branch" type="button">Add branch</button></div>
             <div class="grid">${
               branchesIn(sector.id)
                 .map(
                   (c) =>
                     `<button class="branch" data-branch="${escapeText(c.id)}"><strong>${escapeText(c.name)}</strong><span class="muted">${childrenOf(c.id).length} sub · ${memoriesOf(c.id).length} saved</span></button>`,
                 )
                 .join("") || `<p class="muted">No branches in this region yet.</p>`
             }</div>`
          : `<h2 style="font-family:Fraunces,serif;font-weight:560">${escapeText(branch.name)}</h2>
             <div class="row" style="margin-bottom:0.8rem"><button class="primary" id="add-sub" type="button">Add sub-branch</button></div>
             <div class="tabs" role="tablist">
               ${memories.map((m) => `<button type="button" data-memory="${escapeText(m.id)}" aria-selected="${active?.id === m.id}">${escapeText(m.title)}</button>`).join("")}
               <button type="button" id="new-tab" class="gold" aria-selected="${!active}">+ New</button>
             </div>
             ${
               active
                 ? `<article class="card memory" style="padding:1rem;margin-top:0.8rem"><strong>${escapeText(active.title)}</strong><p>${escapeText(active.transcript || active.body)}</p></article>`
                 : `<form id="note" class="card" style="padding:1rem;margin-top:0.8rem"><label>Title<input id="note-title" maxlength="120"></label><label>Note<textarea id="note-body"></textarea></label><div class="row" style="margin-top:0.8rem"><button class="primary" type="submit">Save note</button></div></form>`
             }
             ${
               childrenOf(branch.id).length
                 ? `<div class="grid" style="margin-top:0.8rem">${childrenOf(branch.id)
                     .map(
                       (c) =>
                         `<button class="branch" data-branch="${escapeText(c.id)}"><strong>${escapeText(c.name)}</strong></button>`,
                     )
                     .join("")}</div>`
                 : ""
             }`
    }
  `;

  app.querySelector("#back")?.addEventListener("click", () => {
    sectorId = null;
    branchId = null;
    render();
  });
  app.querySelector("#up")?.addEventListener("click", () => {
    branchId = null;
    memoryId = null;
    render();
  });
  app.querySelectorAll("[data-sector]").forEach((el) =>
    el.addEventListener("click", () => {
      sectorId = el.dataset.sector;
      branchId = null;
      render();
    }),
  );
  app.querySelectorAll("[data-branch]").forEach((el) =>
    el.addEventListener("click", () => {
      branchId = el.dataset.branch;
      const sectorOf = backup?.concepts.find((c) => c.id === branchId);
      if (sectorOf?.sectorId) sectorId = sectorOf.sectorId;
      memoryId = memoriesOf(branchId)[0]?.id || null;
      render();
    }),
  );
  app.querySelector("#add-branch")?.addEventListener("click", () => addBranch(null));
  app.querySelector("#add-sub")?.addEventListener("click", () => addBranch(branchId));
  app.querySelectorAll("[data-memory]").forEach((el) =>
    el.addEventListener("click", () => {
      memoryId = el.dataset.memory;
      render();
    }),
  );
  app.querySelector("#new-tab")?.addEventListener("click", () => {
    memoryId = null;
    render();
  });
  app.querySelector("#note")?.addEventListener("submit", (event) => {
    event.preventDefault();
    addNote();
  });
}

const dialog = document.querySelector("#settings");
document.querySelector("#open-settings").addEventListener("click", () => {
  const config = loadConfig();
  dialog.querySelector("#owner").value = config?.owner || "";
  dialog.querySelector("#repo").value = config?.repo || "";
  dialog.querySelector("#branch").value = config?.branch || "main";
  dialog.querySelector("#token").value = config?.token || "";
  dialog.showModal();
});
dialog.querySelector("#close-settings").addEventListener("click", () => dialog.close());
dialog.querySelector("#forget").addEventListener("click", () => {
  dialog.querySelector("#token").value = "";
  clearConfig();
  activate(null);
  setStatus("Token removed from this browser.");
  dialog.close();
});
dialog.querySelector("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const candidate = {
    owner: dialog.querySelector("#owner").value,
    repo: dialog.querySelector("#repo").value,
    branch: dialog.querySelector("#branch").value,
    token: dialog.querySelector("#token").value,
    path: "data/app_data.json",
  };
  candidate.owner = candidate.owner.trim();
  candidate.repo = candidate.repo.trim();
  candidate.token = candidate.token.trim();
  candidate.branch = candidate.branch.trim() || "main";
  try {
    const repo = await testConnection(candidate);
    await readData(candidate);
    if (uploading) throw new Error("Wait for the current upload to finish.");
    if (
      !confirm(
        "Connect to " +
          repo.fullName +
          " (" +
          (repo.private ? "private" : "PUBLIC") +
          "), branch " +
          candidate.branch +
          "? Future notes here will upload automatically.",
      )
    )
      return;
    const local = !config && envelope.backup ? envelope : null;
    activate(saveConfig(candidate));
    setStatus(`Connected to ${repo.fullName}.`);
    dialog.close();
    if ((await sync()) && local && !envelope.backup && confirm("Copy your device-only notes into this empty repository?")) {
      state.envelope = envelope = structuredClone(local);
      scheduleSave();
      render();
    }
  } catch (err) {
    setStatus(err.message);
  }
});

render();
if (config) void sync();
else setStatus("Saved on this device until you connect GitHub.");
