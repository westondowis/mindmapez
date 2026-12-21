import { createPortal } from "react-dom";
import { VoiceGlow } from "@/lib/voice-glow";
import { VoicePanel } from "@/components/brain/voice-panel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  useNodesInitialized,
  useReactFlow,
  useViewport,
  useStore,
  useNodes,
  type Edge,
  type Node,
  type OnNodeDrag,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDown, Plus } from "lucide-react";
import { toast } from "sonner";
import { BrainOverview } from "@/components/brain/brain-overview";
import { BranchComposer } from "@/components/brain/branch-composer";
import { BranchSheet } from "@/components/brain/branch-sheet";
import { NavTrail } from "@/components/brain/nav-trail";
import { RecordDock } from "@/components/brain/record-dock";
import { SectorEditor } from "@/components/brain/sector-editor";
import { SectorGuide } from "@/components/brain/sector-guide";
import { Button } from "@/components/ui/button";
import { markAccountDirty, registerAccountFlusher } from "@/lib/account-persist";
import {
  breadcrumbPath,
  childrenOf,
  defaultSectors,
  loadBrainNav,
  saveBrainNav,
  sectorById,
  type BrainSector,
  type BrainSectorId,
  type Crumb,
} from "@/lib/brain";
import { KIND_COLOR } from "@/lib/kind-styles";
import {
  createBranch,
  deleteBranch,
  duplicateBranch,
  moveBranch,
  saveBrainSectors,
  updateBranch,
} from "@/lib/server/branches";
import { createMemory, savePositions } from "@/lib/server/memories";
import { layoutAnchoredMemories, memoriesForBranch } from "@/lib/branch-memories";
import { QuickAdd } from "@/components/mesh/quick-add";
import { levelLabel } from "@/lib/quick-add-level";
import type { Concept, GraphPayload } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { IngestItem } from "@/lib/ingest";
import { saveIngestItem } from "@/lib/digestion/client-save";
import { memoryContentLength, synapseLayout } from "@/lib/synapse";
import {
  SAFE_MARGIN,
  MIN_FAN_SIDE,
  MEMORY_BOX,
  getMemoryCellCount,
  memoryNodeOrigin,
  translateRoute,
  type MemoryRoute,
} from "@/lib/synapse-route";
import { dockCenter, placeMemories } from "@/lib/memory-placement";
import { edgeTypes, nodeTypes } from "./nodes";
import { PORTAL_EVENT } from "./black-hole-portal";
import { runPortalWarp } from "./portal-warp";
import { portalLabel } from "@/lib/portal-warp";
import { childBelowParent } from "@/lib/branch-edge";
import { GraphSearchDialog } from "./graph-search";
import { BranchDetailOverlay } from "./branch-detail-overlay";
import { DETAIL_CLOSED, centerYAbovePanel, isDoubleTap, selectDetail, toggleDetail, type DetailState, type Tap } from "@/lib/branch-detail-state";
import { branchUpDestination, lockBranchViewport } from "./branch-viewport";
import { reconcileGraphNodes } from "@/lib/graph-presentation";
import { resolveSearchTarget, type SearchTarget } from "@/lib/graph-search";
import { EmojiGlyph } from "@/components/emoji-glyph";
import { playMemorySavedSfx, playPortalWarpSfx } from "@/lib/nether-audio";

const ME_ID = "me";
const SECTOR_HUB = "__sector__";
const DRAFT_ID = "__draft__";

function ring(index: number, total: number, radius: number, origin = { x: 0, y: 0 }) {
  const angle = (index / Math.max(total, 1)) * Math.PI * 2 - Math.PI / 2;
  return { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
}

function rowBelow(index: number, total: number, origin = { x: 0, y: 0 }, gap = 200, drop = 230) {
  const span = Math.max(total, 1) - 1;
  return { x: origin.x - (span * gap) / 2 + index * gap, y: origin.y + drop };
}

const TREE_GAP_X = 230;
const TREE_GAP_Y = 270;

/**
 * Deterministic tidy-tree layout: every subtree gets a horizontal slot as wide as its
 * leaf count, parents sit centred over their children, and each depth is its own row,
 * so nodes can never stack. Rows start well below the origin, clear of the Move Up button.
 */
function layoutTree(concepts: Concept[], sectorId: string, focusId?: string | null) {
  const positions = new Map<string, { x: number; y: number }>();
  const fin = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
  const focused = !!focusId && focusId !== sectorId;
  const parent = focused ? concepts.find((c) => c.id === focusId) : undefined;
  const origin = focused ? { x: fin(parent?.positionX), y: fin(parent?.positionY) } : { x: 0, y: 40 };
  const roots = focused ? childrenOf(concepts, focusId!) : childrenOf(concepts, null, sectorId);
  const seen = new Set<string>();
  const leaves = (id: string): number => {
    if (seen.has(id)) return 1;
    seen.add(id);
    const kids = childrenOf(concepts, id);
    return kids.length ? kids.reduce((n, k) => n + leaves(k.id), 0) : 1;
  };
  const place = (id: string, left: number, depth: number, visited: Set<string>): number => {
    // Returns the slot width used (in leaves). `visited` guards against cyclic parent links.
    visited.add(id);
    const kids = childrenOf(concepts, id).filter((k) => !visited.has(k.id));
    let used = 0;
    const slots = kids.map((k) => {
      const w = place(k.id, left + used, depth + 1, visited);
      const start = left + used;
      used += w;
      return { start, w };
    });
    const width = Math.max(used, 1);
    const centre = slots.length ? left + used / 2 : left + 0.5;
    positions.set(id, { x: origin.x + centre * TREE_GAP_X, y: origin.y + depth * TREE_GAP_Y });
    return width;
  };
  const visited = new Set<string>();
  const total = roots.reduce((n, r) => n + (seen.clear(), leaves(r.id)), 0) || 1;
  let cursor = -total / 2;
  for (const r of roots) {
    cursor += place(r.id, cursor, 1, visited);
  }
  // Final guard: never hand back a non-finite coordinate.
  for (const [id, p] of positions) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) positions.delete(id);
  }
  return positions;
}

function linkedTo(graph: GraphPayload, id: string, conceptId: string) {
  return graph.connections.some(
    (e) =>
      (e.sourceId === id && e.targetId === conceptId) ||
      (e.targetId === id && e.sourceId === conceptId),
  );
}

function toTourElements(
  graph: GraphPayload,
  filter: string | null,
  focusId: string | null,
  memory: { openId: string | null; onEdit: (id: string) => void; onDismiss: () => void; onOpenCluster?: (branchId: string) => void },
) {
  const now = Date.now();
  const cats = graph.concepts.filter((c) => !c.parentId);
  const showAll = filter === "__all__";
  const hubOnly = filter === null;
  const neighbor = new Set<string>();
  if (focusId) {
    neighbor.add(focusId);
    for (const e of graph.connections) {
      if (e.sourceId === focusId) neighbor.add(e.targetId);
      if (e.targetId === focusId) neighbor.add(e.sourceId);
    }
  }
  const nodes: Node[] = [
    {
      id: ME_ID,
      type: "me",
      position: { x: 0, y: 0 },
      data: { label: graph.displayName?.split(" ")[0]?.toUpperCase() || "ME" },
      draggable: false,
      selectable: false,
    },
  ];
  const conceptPos = new Map<string, { x: number; y: number }>();
  const visibleConcepts = graph.concepts.filter((c) => {
    if (hubOnly) return !c.parentId;
    if (showAll) return true;
    if (!filter) return !c.parentId;
    return c.id === filter || linkedTo(graph, c.id, filter) || c.parentId === filter;
  });
  visibleConcepts.forEach((c, i) => {
    const isCat = !c.parentId;
    let pos: { x: number; y: number };
    if (hubOnly || (showAll && isCat)) {
      pos = ring(cats.findIndex((x) => x.id === c.id), cats.length, 300);
    } else if (filter && c.id === filter) {
      pos = { x: 0, y: -40 };
    } else if (filter) {
      const siblings = visibleConcepts.filter((x) => x.id !== filter);
      const si = siblings.findIndex((x) => x.id === c.id);
      pos = ring(si, siblings.length, 170, { x: 0, y: -40 });
    } else {
      pos = ring(i, visibleConcepts.length, 220);
    }
    if (c.positionX != null && c.positionY != null) {
      pos = { x: c.positionX, y: c.positionY };
    }
    conceptPos.set(c.id, pos);
    const dimmed = Boolean(focusId && !neighbor.has(c.id) && c.id !== focusId);
    nodes.push({
      id: c.id,
      type: "concept",
      position: pos,
      data: {
        name: c.name,
        icon: c.icon,
        emoji: c.emoji,
        color: c.color,
        count: c.memoryCount,
        childCount: childrenOf(graph.concepts, c.id).length,
        dimmed,
        selected: focusId === c.id,
      },
    });
  });
  if (!hubOnly) {
    const memories = graph.memories.filter((m) => showAll || (filter && linkedTo(graph, m.id, filter)));
    const origin = filter && filter !== "__all__" ? (conceptPos.get(filter) ?? { x: 0, y: 0 }) : { x: 0, y: 0 };
    memories.forEach((m, i) => {
      const dimmed = Boolean(focusId && !neighbor.has(m.id) && m.id !== focusId);
      const created = new Date(m.createdAt).getTime();
      const recent = now - created < 1000 * 60 * 60 * 36;
      const pos =
        m.positionX != null && m.positionY != null
          ? { x: m.positionX, y: m.positionY }
          : showAll
            ? ring(i, memories.length, 520)
            : ring(i, memories.length, 280, origin);
      nodes.push({
        id: m.id,
        type: "memory",
        position: pos,
        data: {
          title: m.title,
          kind: m.nodeKind,
          importance: m.importance,
          recent,
          glow: m.accessCount >= 4 || m.importance >= 5,
          dimmed,
          emoji: m.emoji,
          color: m.color,
          contentLength: memoryContentLength(m),
          expanded: memory.openId === m.id,
          onEdit: () => memory.onEdit(m.id),
          onDismiss: memory.onDismiss,
        },
      });
    });
  }
  const visible = new Set(nodes.map((n) => n.id));
  const edges: Edge[] = [];
  for (const c of cats) {
    if (!visible.has(c.id)) continue;
    edges.push({
      id: `me-${c.id}`,
      source: ME_ID,
      target: c.id,
      style: { stroke: "rgb(136 187 216 / 42%)", strokeWidth: 1.8 },
    });
  }
  for (const e of graph.connections) {
    if (!visible.has(e.sourceId) || !visible.has(e.targetId)) continue;
    const focused = !focusId || e.sourceId === focusId || e.targetId === focusId;
    edges.push({
      id: e.id,
      source: e.sourceId,
      target: e.targetId,
      style: {
        stroke: focused ? "rgb(136 187 216 / 55%)" : "rgb(136 187 216 / 16%)",
        strokeWidth: Math.max(1, e.strength * 3.2),
      },
    });
  }
  return { nodes, edges };
}

function toBranchElements(
  graph: GraphPayload,
  sectorId: string,
  branchId: string | null,
  selectedId: string | null,
  draftParent: string | null | false,
  expanded: Set<string>,
  editingId: string | null,
  sectors: BrainSector[],
  memory: { openId: string | null; onEdit: (id: string) => void; onDismiss: () => void; onOpenCluster?: (branchId: string) => void },
  safeX: { minX: number; maxX: number } | null = null,
) {
  const sector = sectorById(sectorId, sectors);
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const now = Date.now();

  if (!branchId) {
    nodes.push({
      id: SECTOR_HUB,
      type: "sector",
      position: { x: 0, y: 0 },
      data: { label: sector.label, kicker: sector.kicker, selected: true },
      draggable: false,
    });
    nodes.push({
      id: "__move_up__", type: "portal", position: { x: 0, y: -230 }, draggable: false,
      data: { label: portalLabel({ inSector: true, branchId: null, parentName: null, sectorName: sector.label }) },
    });
    edges.push({
      id: "move-up-tether",
      source: "__move_up__",
      target: SECTOR_HUB,
      type: "branchFlow",
      style: { stroke: "rgb(168 85 247 / 55%)", strokeWidth: 1.4, strokeDasharray: "5 6" },
    });
    const primaries = childrenOf(graph.concepts, null, sectorId);
    primaries.forEach((c, i) => {
      // Some older layouts place the first primary directly over the return portal.
      // Preserve custom positions unless their node box collides with another node.
      const free = (x: number, y: number) => nodes.every(n =>
        Math.abs(n.position.x - x) >= (n.type === "portal" ? 160 : 124) ||
        Math.abs(n.position.y - y) >= (n.type === "portal" ? 185 : 124));
      const pos = c.positionX != null && c.positionY != null && free(c.positionX, c.positionY)
        ? { x: c.positionX, y: c.positionY }
        : rowBelow(i, primaries.length, { x: 0, y: 0 }, 210, 190);
      while (!free(pos.x, pos.y)) pos.y += 150;
      const kids = childrenOf(graph.concepts, c.id);
      nodes.push({
        id: c.id,
        type: "concept",
        position: pos,
        selected: selectedId === c.id,
        data: {
          name: c.name,
          icon: c.icon,
          emoji: c.emoji,
          color: c.color,
          count: c.memoryCount,
          childCount: kids.length,
          selected: selectedId === c.id,
          isEditing: editingId === c.id,
          expanded: expanded.has(c.id),
          firstLayer: true,
        },
      });
      edges.push({
        id: `hub-${c.id}`,
        source: SECTOR_HUB,
        target: c.id,
        type: "branchFlow",
        data: { pulse: selectedId === c.id },
        style: {
          stroke: selectedId === c.id ? "rgb(249 197 75 / 70%)" : "rgb(136 187 216 / 45%)",
          strokeWidth: selectedId === c.id ? 2.6 : 1.6,
        },
      });
    });
    if (draftParent === false) {
      /* no preview */
    } else if (draftParent) {
      const origin = nodes.find((n) => n.id === draftParent);
      const originPos = origin?.position ?? { x: 0, y: 0 };
      nodes.push({
        id: DRAFT_ID,
        type: "concept",
        position: { x: originPos.x + 160, y: originPos.y + 40 },
        draggable: false,
        data: { name: "New sub-branch", emoji: "✨", color: "gold", count: 0, isDraft: true, selected: true },
      });
      edges.push({
        id: "draft-edge",
        source: draftParent,
        target: DRAFT_ID,
        style: { stroke: "rgb(249 197 75 / 70%)", strokeWidth: 1.6, strokeDasharray: "6 6" },
      });
    } else {
      nodes.push({
        id: DRAFT_ID,
        type: "concept",
        position: ring(primaries.length, primaries.length + 1, 240),
        draggable: false,
        data: { name: "New branch", emoji: "✨", color: "gold", count: 0, isDraft: true, selected: true },
      });
      edges.push({
        id: "draft-edge",
        source: SECTOR_HUB,
        target: DRAFT_ID,
        style: { stroke: "rgb(249 197 75 / 70%)", strokeWidth: 1.6, strokeDasharray: "6 6" },
      });
    }
    return { nodes, edges };
  }

  const current = graph.concepts.find((c) => c.id === branchId);
  if (!current) return { nodes, edges };
  nodes.push({
    id: current.id,
    type: "concept",
    position:
      current.positionX != null && current.positionY != null
        ? { x: current.positionX, y: current.positionY }
        : { x: 0, y: 0 },
    selected: selectedId === current.id,
    data: {
      name: current.name,
      icon: current.icon,
      emoji: current.emoji,
      color: current.color,
      count: current.memoryCount,
      childCount: childrenOf(graph.concepts, current.id).length,
      selected: selectedId === current.id,
      isParent: true,
      isEditing: editingId === current.id,
      expanded: true,
    },
  });
  const currentPos = nodes.find((n) => n.id === current.id)?.position ?? { x: 0, y: 0 };
  const parentName = current.parentId ? (graph.concepts.find((c) => c.id === current.parentId)?.name ?? null) : null;
  nodes.push({
    id: "__move_up__",
    type: "portal",
    position: { x: currentPos.x, y: currentPos.y - 230 },
    draggable: false,
    data: { label: portalLabel({ inSector: true, branchId: current.id, parentName, sectorName: sector.label }) },
  });
  edges.push({
    id: "move-up-tether",
    source: "__move_up__",
    target: current.id,
    type: "branchFlow",
    style: { stroke: "rgb(168 85 247 / 55%)", strokeWidth: 1.4, strokeDasharray: "5 6" },
  });
  const kids = childrenOf(graph.concepts, current.id);
  kids.forEach((k, i) => {
    // Children sit in a row below their parent. A stored position that would overlap the
    // parent's memory column (left of / level with the hub) falls back to the row, so a new
    // sub-branch can never look like it owns the parent's memories.
    const stored = k.positionX != null && k.positionY != null ? { x: k.positionX, y: k.positionY } : null;
    const pos = stored && childBelowParent(stored, currentPos) ? stored : rowBelow(i, kids.length, currentPos);
    nodes.push({
      id: k.id,
      type: "concept",
      position: pos,
      selected: selectedId === k.id,
      data: {
        name: k.name,
        icon: k.icon,
        emoji: k.emoji,
        color: k.color,
        count: k.memoryCount,
        childCount: childrenOf(graph.concepts, k.id).length,
        selected: selectedId === k.id,
        isEditing: editingId === k.id,
        expanded: expanded.has(k.id),
      },
    });
    edges.push({
      id: `${current.id}-${k.id}`,
      source: current.id,
      target: k.id,
      type: "branchFlow",
      data: { pulse: selectedId === k.id },
      style: {
        stroke: selectedId === k.id ? "rgb(249 197 75 / 75%)" : "rgb(155 134 201 / 55%)",
        strokeWidth: selectedId === k.id ? 2.4 : 1.6,
      },
    });
  });
  // Newest memories claim the best wing slots; the rest collapse into one "+N more" node.
  const memories = [...memoriesForBranch(graph.memories, graph.connections, current.id)].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  const hub = nodes.find((n) => n.id === current.id)?.position ?? { x: 0, y: 0 };
  // Node frame: React Flow centres nodes (nodeOrigin 0.5), memories are positioned by their top-left, so
  // the frame is the flow frame shifted by half a memory box.
  const FRAME = { x: MEMORY_BOX.w / 2, y: (MEMORY_BOX.h) / 2 };
  const toFrame = (p: { x: number; y: number }) => ({ x: p.x + FRAME.x, y: p.y + FRAME.y });
  const hubC = toFrame(hub);
  const kidCenters = kids.map((k) => toFrame(nodes.find((n) => n.id === k.id)?.position ?? hub));
  const placement = placeMemories({
    hubC,
    children: kidCenters,
    cells: memories.map((m) => getMemoryCellCount(memoryContentLength(m) || (m.title?.length ?? 0))),
    // The measured band can be stale or squeezed mid-animation; never let it pinch the fan closer
    // than MIN_FAN_SIDE to the hub.
    minX: safeX ? Math.min(safeX.minX, dockCenter(hubC).x - MIN_FAN_SIDE) : undefined,
    maxX: safeX ? Math.max(safeX.maxX, dockCenter(hubC).x + MIN_FAN_SIDE) : undefined,
  });
  const ringCenter = placement.ringC;
  const pushMemoryNode = (id: string, route: MemoryRoute, data: Record<string, unknown>) => {
    const { x, y } = memoryNodeOrigin(route.soma);
    const rel = { x: ringCenter.x - x, y: ringCenter.y - y };
    nodes.push({
      id,
      type: "memory",
      position: { x, y },
      draggable: false,
      data: {
        ...data,
        synapse: true,
        route: translateRoute(route, -x, -y),
        ringCenter: rel,
        offset: { x: x - hub.x, y: y - hub.y },
        anchorId: current.id,
      },
    });
    edges.push({ id: `mem-${id}`, source: current.id, target: id, animated: false, style: { stroke: "transparent", strokeWidth: 0 } });
  };
  memories.forEach((m, i) => {
    const slot = placement.placed[i];
    if (!slot) return;
    const created = new Date(m.createdAt).getTime();
    const chars = memoryContentLength(m) || (m.title?.length ?? 0);
    pushMemoryNode(m.id, slot.route, {
      title: m.title,
      kind: m.nodeKind,
      importance: m.importance,
      recent: now - created < 1000 * 60 * 60 * 36,
      glow: m.accessCount >= 4 || m.importance >= 5,
      emoji: m.emoji,
      color: m.color,
      contentLength: chars,
      expanded: memory.openId === m.id,
      onEdit: () => memory.onEdit(m.id),
      onDismiss: memory.onDismiss,
    });
  });
  if (placement.cluster && placement.overflow > 0) {
    pushMemoryNode(`${current.id}::more`, placement.cluster.route, {
      title: `+${placement.overflow} more`,
      kind: "note",
      importance: 0,
      recent: false,
      glow: false,
      cluster: { count: placement.overflow, onOpen: () => memory.onOpenCluster?.(current.id) },
    });
  }
  if (typeof draftParent === "string") {
    const origin = nodes.find((n) => n.id === draftParent)?.position ?? { x: 0, y: 0 };
    nodes.push({
      id: DRAFT_ID,
      type: "concept",
      position: { x: origin.x + 150, y: origin.y + 80 },
      draggable: false,
      data: { name: "New sub-branch", emoji: "✨", color: "gold", count: 0, isDraft: true, selected: true },
    });
    edges.push({
      id: "draft-edge",
      source: draftParent,
      target: DRAFT_ID,
      style: { stroke: "rgb(249 197 75 / 75%)", strokeWidth: 1.8, strokeDasharray: "6 6" },
    });
  }
  return { nodes, edges };
}

/** Mirrors the live pan/zoom into a ref so the safe band can be snapshotted without re-rendering the canvas. */
function ViewportProbe({ target }: { target: { current: { x: number; y: number; zoom: number } } }) {
  const { x, y, zoom } = useViewport();
  target.current = { x, y, zoom };
  return null;
}

/** While the details sheet is open, pan so the selected node stays centred in the space above it. */
function KeepVisible({ nodeId, panelPx }: { nodeId: string | null; panelPx: number }) {
  const flow = useReactFlow();
  useEffect(() => {
    if (!nodeId || panelPx <= 0) return;
    const node = flow.getNode(nodeId);
    if (!node) return;
    const { zoom } = flow.getViewport();
    void flow.setCenter(node.position.x, centerYAbovePanel(node.position.y, zoom, panelPx), { zoom, duration: 260 });
  }, [nodeId, panelPx, flow]);
  return null;
}

/** React Flow fits once on mount. Fit again after rotation, keyboard or header
 * changes and after adding a node, without resetting the user's pan on ordinary selection or drag. */
function FitOnResize({ holdRef, viewKey }: { holdRef: { current: string | null }; viewKey: string }) {
  const width = useStore(s => s.width);
  const height = useStore(s => s.height);
  const flow = useReactFlow();
  const ready = useNodesInitialized();
  const lastKey = useRef<string | null>(null);
  const lastSize = useRef("");
  const pending = useRef<number | null>(null);
  useEffect(() => {
    // Fit only when the user navigates to another sector/branch or the canvas really resizes.
    // Selecting, zooming or re-measuring nodes must never reset the user's zoom.
    if (!ready || !width || !height) return;
    const size = `${width}x${height}`;
    const navigated = lastKey.current !== viewKey;
    const resized = lastSize.current !== size;
    if (!navigated && !resized) return;
    lastKey.current = viewKey;
    lastSize.current = size;
    if (pending.current !== null) cancelAnimationFrame(pending.current);
    pending.current = requestAnimationFrame(() => {
      pending.current = null;
      const enteredId = holdRef.current;
      if (enteredId) {
        // Entering a branch while zoomed in: keep the user's zoom and centre on the branch they just opened.
        holdRef.current = null;
        const node = flow.getNode(enteredId);
        if (node) void flow.setCenter(node.position.x, node.position.y, { zoom: flow.getZoom(), duration: 260 });
        return;
      }
      void flow.fitView({ padding: 0.18 });
    });
  }, [flow, width, height, ready, viewKey, holdRef]);
  return null;
}

/** Wait for real node measurements before centering a deep-search destination. */
function SearchFocus({ target }: { target: { id: string; request: number } | null }) {
  const ready = useNodesInitialized();
  const flow = useReactFlow();
  const nodes = useNodes();
  const done = useRef<number | null>(null);
  useEffect(() => {
    if (!target || !ready || done.current === target.request || !nodes.some(node => node.id === target.id)) return;
    done.current = target.request;
    void flow.fitView({ nodes: [{ id: target.id }], padding: 0.7, duration: 420, minZoom: 1, maxZoom: 1.6 });
  }, [target, ready, flow, nodes]);
  return null;
}

export function MeshCanvas({
  graph,
  onSelectMemory,
  onEditMemory,
  onDismissMemory,
  forceFilter,
  touring = false,
  guide = false,
  spotlightId,
  onGuidePick,
  searchTarget,
}: {
  searchTarget?: SearchTarget;
  graph: GraphPayload;
  onSelectMemory: (id: string) => void;
  /** Edit from the memory popover: opens the sheet already in edit mode. Falls back to onSelectMemory. */
  onEditMemory?: (id: string) => void;
  /** Pane (empty canvas) click: close any memory detail/edit UI. */
  onDismissMemory?: () => void;
  forceFilter?: string | null;
  touring?: boolean;
  guide?: boolean;
  spotlightId?: BrainSectorId | null;
  onGuidePick?: (id: BrainSectorId) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const saved = useRef(typeof window === "undefined" ? null : loadBrainNav());
  const glow = useMemo(() => new VoiceGlow(), []);
  const [speaking, setSpeaking] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [sectorId, setSectorId] = useState<string | null>(
    touring || guide ? null : (saved.current?.sectorId ?? null),
  );
  const [branchId, setBranchId] = useState<string | null>(
    touring || guide ? null : (saved.current?.branchId ?? null),
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    touring || guide ? null : (saved.current?.branchId ?? null),
  );
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(touring ? [] : saved.current?.expanded ?? []),
  );
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState<Concept | null>(null);
  const [editingSectorId, setEditingSectorId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tourFilter, setTourFilter] = useState<string | null>(forceFilter ?? null);
  const [tourFocus, setTourFocus] = useState<string | null>(null);
  const [openMemoryId, setOpenMemoryId] = useState<string | null>(null);
  const [searchFocus, setSearchFocus] = useState<{ id: string; request: number } | null>(null);
  const searchSequence = useRef(0);
  const consumedTarget = useRef<string | null>(null);
  const [detail, setDetail] = useState<DetailState>(DETAIL_CLOSED);
  const detailBranchId = detail.branchId;
  const setDetailBranchId = useCallback((id: string | null) => setDetail((d) => (id ? selectDetail(d, id) : DETAIL_CLOSED)), []);
  const [panelPx, setPanelPx] = useState(0);
  const lastTap = useRef<Tap | null>(null);
  const [sortAsk, setSortAsk] = useState(false);
  const [mounted, setMounted] = useState(false);
  const onSelectRef = useRef(onSelectMemory);
  onSelectRef.current = onSelectMemory;
  const onEditRef = useRef(onEditMemory);
  onEditRef.current = onEditMemory;
  // Close the floating memory popover before the sheet opens, so it never covers the edit form.
  const editMemory = useCallback((id: string) => {
    setOpenMemoryId(null);
    (onEditRef.current ?? onSelectRef.current)(id);
  }, []);
  // Set when the user enters a branch by double-tap. The next fit keeps the current zoom and centres on that branch.
  const zoomHold = useRef<string | null>(null);
  const holdZoomFor = useCallback((id: string) => {
    zoomHold.current = id;
    // Drop the hold if no re-layout follows, so a later unrelated change still fits normally.
    window.setTimeout(() => { if (zoomHold.current === id) zoomHold.current = null; }, 1200);
  }, []);
  const dismissMemory = useCallback(() => setOpenMemoryId(null), []);
  useEffect(() => setMounted(true), []);
  useEffect(() => lockBranchViewport(document), []);
  useEffect(() => {
    if (forceFilter !== undefined) setTourFilter(forceFilter);
  }, [forceFilter]);

  useEffect(() => {
    if (touring) return;
    saveBrainNav({
      sectorId,
      branchId,
      expanded: [...expanded],
    });
  }, [sectorId, branchId, expanded, touring]);

  const viewKey = touring
    ? `tour-${tourFilter ?? "hubs"}`
    : sectorId
      ? `s-${sectorId}-b-${branchId ?? "root"}`
      : "overview";

  const draftParent: string | null | false = composing
    ? selectedId && graph.concepts.some((c) => c.id === selectedId)
      ? selectedId
      : null
    : false;

  // Safe horizontal band (flow units) for neuron somas: 44px inside the canvas edges at the current view.
  const [controlSlot, setControlSlot] = useState<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef({ x: 0, y: 0, zoom: 1 });
  const [safeX, setSafeX] = useState<{ minX: number; maxX: number } | null>(null);
  const safeXRef = useRef(safeX);
  safeXRef.current = safeX;
  useEffect(() => {
    const el = frameRef.current;
    if (!el || typeof window === "undefined") return;
    const measure = () => {
      const w = el.clientWidth;
      const { x, zoom } = viewportRef.current;
      if (w <= 0 || zoom <= 0) return;
      const next = { minX: (SAFE_MARGIN - x) / zoom, maxX: (w - SAFE_MARGIN - x) / zoom };
      const cur = safeXRef.current;
      if (cur && Math.abs(cur.minX - next.minX) < 8 && Math.abs(cur.maxX - next.maxX) < 8) return;
      setSafeX(next);
    };
    // Wait for the view to settle after a navigation (fitView animates), then snapshot the band.
    const t = window.setTimeout(measure, 650);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure());
    ro?.observe(el);
    return () => {
      window.clearTimeout(t);
      ro?.disconnect();
    };
  }, [sectorId, branchId]);

  const built = useMemo(() => {
    const memory = {
      openId: openMemoryId,
      onEdit: editMemory,
      onDismiss: dismissMemory,
      // The "+N more" node opens the branch panel, which lists every memory on the branch.
      onOpenCluster: (branchId: string) => {
        setOpenMemoryId(null);
        setDetailBranchId(branchId);
      },
    };
    if (touring) return toTourElements(graph, tourFilter, tourFocus, memory);
    if (!sectorId) return { nodes: [] as Node[], edges: [] as Edge[] };
    return toBranchElements(
      graph,
      sectorId,
      branchId,
      selectedId,
      draftParent,
      expanded,
      editing?.id ?? null,
      graph.sectors?.length ? graph.sectors : defaultSectors(),
      memory,
      safeX,
    );
  }, [safeX, graph, touring, tourFilter, tourFocus, sectorId, branchId, selectedId, draftParent, expanded, editing, openMemoryId, editMemory, dismissMemory, setDetailBranchId]);

  const [nodes, setNodes, onNodesChange] = useNodesState(built.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(built.edges);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const viewRef = useRef(viewKey);
  useEffect(() => {
    const same = viewRef.current === viewKey;
    viewRef.current = viewKey;
    setNodes(reconcileGraphNodes(built.nodes, nodesRef.current, same).map(node => ({
      ...node, data: { ...node.data, focused: node.type === "memory" && node.id === searchFocus?.id },
    })));
    setEdges(built.edges);
  }, [built, viewKey, searchFocus, setEdges, setNodes]);

  const persist = useMutation({
    mutationFn: savePositions,
    // Keep the cached graph in step so navigating away and back reads the saved coordinates.
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["graph"] }),
  });
  const sortMut = useMutation({
    mutationFn: async () => {
      if (!sectorId) return;
      const focus = selectedConcept?.id ?? branchId;
      const positions = layoutTree(graph.concepts, sectorId, focus);
      const nodesToSave = [...positions.entries()].map(([id, p]) => ({
        id,
        type: "concept" as const,
        x: p.x,
        y: p.y,
      }));
      if (!nodesToSave.length) return;
      await savePositions({ data: { nodes: nodesToSave } });
    },
    onSuccess: async () => {
      setSortAsk(false);
      markAccountDirty();
      toast.success("Branches arranged by hierarchy");
      await qc.invalidateQueries({ queryKey: ["graph"] });
    },
    onError: () => toast.error("Could not rearrange the branches."),
  });
  useEffect(() => {
    return registerAccountFlusher(async () => {
      const payload = nodesRef.current
        .filter((n) => n.id !== ME_ID && n.id !== SECTOR_HUB && n.id !== DRAFT_ID && n.id !== "__move_up__")
        .map((n) => ({
          id: n.id,
          type: (n.type === "concept" || n.type === "sector" ? "concept" : "memory") as "concept" | "memory",
          x: n.position.x,
          y: n.position.y,
        }))
        .filter((n) => n.type === "memory" || graph.concepts.some((c) => c.id === n.id));
      if (!payload.length) return;
      await savePositions({ data: { nodes: payload } });
    });
  }, [graph.concepts]);

  const onNodeDrag: OnNodeDrag = useCallback(
    (_e, node) => {
      if (node.type !== "concept") return;
      // Only memories anchored to THIS branch follow it; every other memory stays on its own branch.
      setNodes((nds) => {
        const mems = nds
          .filter((n) => n.type === "memory")
          .map((n) => {
            const d = n.data as { anchorId?: string; contentLength?: number };
            return { id: n.id, anchorId: d.anchorId ?? "", contentLength: d.contentLength ?? 40 };
          })
          .filter((m) => m.anchorId === node.id);
        if (!mems.length) return nds;
        const placed = layoutAnchoredMemories(mems, new Map([[node.id, node.position]]), (c) => synapseLayout(c).width);
        return nds.map((n) => {
          // Docked neurons move rigidly with their branch: same offset, same curve.
          const off = (n.data as { offset?: { x: number; y: number }; anchorId?: string }).offset;
          if (n.type === "memory" && off && (n.data as { anchorId?: string }).anchorId === node.id) {
            return { ...n, position: { x: node.position.x + off.x, y: node.position.y + off.y } };
          }
          const p = placed.get(n.id);
          return p ? { ...n, position: { x: p.x, y: p.y } } : n;
        });
      });
    },
    [setNodes],
  );
  const onNodeDragStop: OnNodeDrag = useCallback(
    (_e, node) => {
      if (node.id === ME_ID || node.id === SECTOR_HUB || node.id === DRAFT_ID || node.id === "__move_up__") return;
      markAccountDirty();
      const moved = [
        {
          id: node.id,
          type: (node.type === "concept" ? "concept" : "memory") as "concept" | "memory",
          x: node.position.x,
          y: node.position.y,
        },
      ];
      // Memories tethered to a dragged branch moved with it; save those too.
      if (node.type === "concept") {
        for (const n of nodesRef.current) {
          if (n.type === "memory" && (n.data as { anchorId?: string }).anchorId === node.id) moved.push({ id: n.id, type: "memory", x: n.position.x, y: n.position.y });
        }
      }
      persist.mutate({ data: { nodes: moved } });
    },
    [persist],
  );

  const invalidate = async () => {
    await qc.invalidateQueries({ queryKey: ["graph"] });
  };

  const createMut = useMutation({
    mutationFn: createBranch,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      setComposing(false);
      setActionError(null);
      toast.success("Branch saved");
      markAccountDirty();
      await invalidate();
      if (res.branch) {
        setSelectedId(res.branch.id);
        if (res.branch.parentId) {
          setBranchId(res.branch.parentId);
          setExpanded((s) => new Set(s).add(res.branch!.parentId!));
        } else {
          setBranchId(null);
        }
      }
    },
  });
  const updateMut = useMutation({
    mutationFn: updateBranch,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      setEditing(null);
      setActionError(null);
      toast.success("Branch updated");
      markAccountDirty();
      await invalidate();
    },
  });
  const moveMut = useMutation({
    mutationFn: moveBranch,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      toast.success("Branch moved");
      markAccountDirty();
      await invalidate();
    },
  });
  const dupMut = useMutation({
    mutationFn: duplicateBranch,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      toast.success("Branch duplicated");
      markAccountDirty();
      await invalidate();
    },
  });
  const delMut = useMutation({
    mutationFn: deleteBranch,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      setEditing(null);
      setSelectedId(null);
      if (branchId && !graph.concepts.some((c) => c.id === branchId && c.id !== editing?.id)) {
        setBranchId(null);
      }
      toast.success("Branch deleted");
      markAccountDirty();
      await invalidate();
    },
  });
  const voiceMut = useMutation({
    mutationFn: createMemory,
    onSuccess: async (res) => {
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Saved to this branch");
      playMemorySavedSfx();
      markAccountDirty();
      await invalidate();
    },
  });
  const fileMut = useMutation({
    mutationFn: ({ item, conceptId }: { item: IngestItem; conceptId: string }) => saveIngestItem(item, { conceptId }),
    onSuccess: async (res) => {
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Saved to this branch");
      playMemorySavedSfx();
      markAccountDirty();
      await invalidate();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not save that file"),
  });
  const sectorMut = useMutation({
    mutationFn: saveBrainSectors,
    onSuccess: async (res) => {
      if (!res.ok) {
        setActionError(res.error);
        toast.error(res.error);
        return;
      }
      setEditingSectorId(null);
      setActionError(null);
      toast.success("Main branch updated");
      markAccountDirty();
      await invalidate();
    },
  });

  const sectors = graph.sectors?.length ? graph.sectors : defaultSectors();
  const selectedConcept = graph.concepts.find((c) => c.id === selectedId) ?? null;
  const detailBranch = graph.concepts.find(c => c.id === detailBranchId) ?? null;
  const crumbs = breadcrumbPath(graph.concepts, sectorId, branchId, sectors);
  const addLabel = selectedConcept
    ? `Add sub-branch to ${selectedConcept.name}`
    : sectorId
      ? `Add primary branch in ${sectorById(sectorId, sectors).label}`
      : "Select a sector first";
  const editingSector = editingSectorId ? sectorById(editingSectorId, sectors) : null;

  const pickSearchResult = useCallback((target: SearchTarget) => {
    const destination = resolveSearchTarget(graph, target);
    if (!destination) {
      toast.error("This result no longer has an owning branch.");
      return;
    }
    setSectorId(destination.sectorId);
    setBranchId(destination.branchId);
    setSelectedId(destination.branchId);
    setExpanded(current => new Set(current).add(destination.branchId));
    setOpenMemoryId(destination.memoryId);
    setDetailBranchId(destination.memoryId ? null : destination.branchId);
    setComposing(false);
    setEditing(null);
    setEditingSectorId(null);
    setSearchFocus({ id: destination.memoryId ?? destination.branchId, request: ++searchSequence.current });
  }, [graph]);

  useEffect(() => {
    if (!searchTarget || touring || guide) return;
    const key = `${searchTarget.type}:${searchTarget.id}`;
    if (consumedTarget.current === key) return;
    consumedTarget.current = key;
    pickSearchResult(searchTarget);
  }, [searchTarget?.id, searchTarget?.type, touring, guide, pickSearchResult]);

  useEffect(() => {
    function onHome() {
      setSearchFocus(null);
      setDetailBranchId(null);
      setSectorId(null);
      setBranchId(null);
      setSelectedId(null);
      setComposing(false);
      setEditing(null);
      setEditingSectorId(null);
    }
    window.addEventListener("mindmesh-home", onHome);
    return () => window.removeEventListener("mindmesh-home", onHome);
  }, []);

  /** Latest ascent logic for the black hole portal (kept in a ref so the window listener never goes stale). */
  const portalNav = () => {
    setDetailBranchId(null);
    const cur = branchId ? graph.concepts.find((c) => c.id === branchId) : null;
    const up = branchUpDestination(branchId, cur?.parentId ?? null);
    if (up.overview) { goOverview(); return; }
    setBranchId(up.branchId);
    setSelectedId(up.branchId);
  };
  const portalNavRef = useRef(portalNav);
  portalNavRef.current = portalNav;
  useEffect(() => {
    const onPortal = (e: Event) => {
      const d = (e as CustomEvent<{ x?: number; y?: number }>).detail;
      playPortalWarpSfx();
      runPortalWarp({ x: d?.x ?? window.innerWidth / 2, y: d?.y ?? window.innerHeight / 2 }, () => portalNavRef.current());
    };
    window.addEventListener(PORTAL_EVENT, onPortal);
    return () => window.removeEventListener(PORTAL_EVENT, onPortal);
  }, []);

  function goOverview() {
    setSearchFocus(null);
    setDetailBranchId(null);
    setSectorId(null);
    setBranchId(null);
    setSelectedId(null);
    setComposing(false);
    setEditing(null);
    setEditingSectorId(null);
  }
  function goBack() {
    setSearchFocus(null);
    setDetailBranchId(null);
    if (composing) {
      setComposing(false);
      return;
    }
    if (editing) {
      setEditing(null);
      return;
    }
    if (editingSectorId) {
      setEditingSectorId(null);
      return;
    }
    if (branchId) {
      const cur = graph.concepts.find((c) => c.id === branchId);
      if (cur?.parentId) {
        setBranchId(cur.parentId);
        setSelectedId(cur.parentId);
      } else {
        setBranchId(null);
        setSelectedId(null);
      }
      return;
    }
    if (sectorId) goOverview();
  }
  function onCrumb(crumb: Crumb) {
    setSearchFocus(null);
    setDetailBranchId(null);
    if (crumb.kind === "overview") goOverview();
    else if (crumb.kind === "sector") {
      setSectorId(crumb.id);
      setBranchId(null);
      setSelectedId(null);
    } else {
      const node = graph.concepts.find((c) => c.id === crumb.id);
      setSectorId(node?.sectorId ?? sectorId);
      setBranchId(crumb.id);
      setSelectedId(crumb.id);
    }
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[role="dialog"]'))) return;
      if (e.key === "Escape") {
        goBack();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!mounted) return <div className="h-full w-full bg-background" />;

  if (touring) {
    return (
      <div className="relative h-full w-full">
        <ReactFlow
          key={viewKey}
          className="mindmesh-flow"
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          autoPanOnNodeFocus={false}
          elevateNodesOnSelect={false}
          nodeOrigin={[0.5, 0.5]}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeClick={(_e, node) => {
            if (node.id === ME_ID) {
              setTourFocus(null);
              setTourFilter(null);
              return;
            }
            if (node.type === "memory") {
              const cluster = (node.data as { cluster?: { onOpen: () => void } }).cluster;
              if (cluster) {
                cluster.onOpen();
                return;
              }
              setDetailBranchId(null);
              setOpenMemoryId(node.id);
              return;
            }
            setTourFocus(node.id);
            setTourFilter((cur) => (cur === node.id ? null : node.id));
          }}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          minZoom={0.2}
          maxZoom={2.4}
          colorMode="dark"
          proOptions={{ hideAttribution: false }}
          nodesConnectable={false}
          deleteKeyCode={null}
        >
          <Background variant={BackgroundVariant.Dots} gap={28} size={1} color="rgb(136 187 216 / 18%)" />
        </ReactFlow>
      </div>
    );
  }

  const showFlow = Boolean(sectorId);
  const recordPath = breadcrumbPath(graph.concepts, sectorId, selectedConcept?.id ?? branchId)
    .filter((c) => c.kind !== "overview")
    .map((c) => c.label)
    .join(" > ");

  const sector = sectorId ? sectorById(sectorId, sectors) : null;
  const showDetails = showFlow && detailBranch && selectedConcept && !composing && !editing && !editingSector && !sortAsk;
  return (
    <div data-testid="branch-viewport" className="absolute inset-0 flex flex-col overflow-hidden overscroll-none">
      {!guide && (
        <header data-testid="mesh-header" className="mesh-header">
          <div className={cn("mx-auto flex w-full gap-2", sector ? "max-w-xl flex-col" : "max-w-3xl items-start")}>
            <NavTrail
              search={<GraphSearchDialog graph={graph} onPick={pickSearchResult} />}
              crumbs={crumbs}
              onCrumb={onCrumb}
              onBack={goBack}
              onOverview={goOverview}
            />
            <SectorGuide
              sector={sector}
              branch={Boolean(branchId)}
              voice={
                <VoicePanel
                  glow={glow}
                  sector={sectorId ?? spotlightId ?? null}
                  branch={branchId ?? detailBranchId ?? null}
                  onSpeaking={setSpeaking}
                  onActiveChange={setVoiceActive}
                  onNavigate={(id) => {
                    const target = graph.concepts.find(c => c.id === id);
                    if (!target) return false;
                    setSearchFocus(null);
                    setDetailBranchId(null);
                    setSelectedId(id);
                    setSectorId(target.sectorId);
                    setBranchId(id);
                    setExpanded(previous => new Set(previous).add(id));
                    return true;
                  }}
                />
              }
              quickAdd={sectorId && (
                <QuickAdd
                  key={`${sectorId}/${branchId ?? ""}`}
                  conceptId={branchId && graph.concepts.some((c) => c.id === branchId) ? branchId : null}
                  label={levelLabel(graph.concepts, sectorById(sectorId, sectors).label, branchId)}
                />
              )}
              details={showDetails && detailBranch && (
                <button type="button" aria-label={`Show details for ${detailBranch.name}`}
                  aria-expanded={detail.expanded}
                  onClick={() => setDetail(d => toggleDetail(d))}
                  className="flex min-h-10 min-w-0 max-w-[45%] items-center gap-1 rounded-full border border-border px-2 text-xs">
                  <span className="truncate"><EmojiGlyph value={detailBranch.emoji} /> {detailBranch.name}</span>
                  <ChevronDown className="size-4 shrink-0" />
                </button>
              )}
              actions={sectorId && !branchId && (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="sector-actions">
                  <Button type="button" size="sm" className="h-10 flex-1 px-2" title={addLabel}
                    onClick={() => { setActionError(null); setComposing(true); }}>
                    <Plus className="size-3.5" />{selectedConcept ? "Add sub-branch" : "Add branch"}
                  </Button>
                  <Button type="button" size="sm" variant="secondary" className="h-10" onClick={() => setEditingSectorId(sectorId)}>Edit</Button>
                  <Button type="button" size="sm" variant="outline" className="h-10" onClick={() => setSortAsk(true)}>Sort</Button>
                </div>
              )}
            />
          </div>
        </header>
      )}
      <div ref={frameRef} data-testid="graph-canvas-frame" className="relative min-h-0 flex-1 overflow-hidden">
      {!showFlow ? (
        <BrainOverview
          glow={glow}
          speaking={speaking}
          voiceActive={voiceActive}
          concepts={graph.concepts}
          sectors={sectors}
          sectorStats={graph.sectorStats}
          spotlightId={guide ? (spotlightId ?? "frontal") : null}
          guide={guide}
          onGuidePick={onGuidePick}
          onOpenSector={(id: BrainSectorId) => {
            setSearchFocus(null);
            setSectorId(id);
            setBranchId(null);
            setSelectedId(null);
          }}
          onEditSector={(id: BrainSectorId) => {
            setActionError(null);
            setEditingSectorId(id);
          }}
        />
      ) : (
        <ReactFlow
          key={viewKey}
          className="mindmesh-flow h-full"
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          autoPanOnNodeFocus={false}
          elevateNodesOnSelect={false}
          nodeOrigin={[0.5, 0.5]}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodeClick={(_e, node) => {
            if (node.id === DRAFT_ID) return;
            if (node.id === "__move_up__") return; // the portal handles its own activation (PORTAL_EVENT)
            if (node.id === SECTOR_HUB) {
              setDetailBranchId(null);
              setSelectedId(null);
              return;
            }
            if (node.type === "memory") {
              const cluster = (node.data as { cluster?: { onOpen: () => void } }).cluster;
              if (cluster) {
                cluster.onOpen();
                return;
              }
              setDetailBranchId(null);
              setOpenMemoryId(node.id);
              return;
            }
            const concept = graph.concepts.find((c) => c.id === node.id);
            if (!concept) return;
            const now = Date.now();
            const twice = isDoubleTap(lastTap.current, concept.id, now);
            lastTap.current = twice ? null : { id: concept.id, at: now };
            if (twice) {
              // iOS rarely fires dblclick on touch: two quick taps enter the branch, panel open or not.
              playPortalWarpSfx();
              setSearchFocus(null);
              setDetailBranchId(null);
              setSelectedId(concept.id);
              setSectorId(concept.sectorId);
              holdZoomFor(concept.id);
              setBranchId(concept.id);
              setExpanded((s) => new Set(s).add(concept.id));
              return;
            }
            setSelectedId(concept.id);
            setDetailBranchId(concept.id);
          }}
          onNodeDoubleClick={(_e, node) => {
            setSearchFocus(null);
            setDetailBranchId(null);
            if (node.id === DRAFT_ID || node.type === "memory") return;
            if (node.id === SECTOR_HUB) {
              setBranchId(null);
              setSelectedId(null);
              return;
            }
            const concept = graph.concepts.find((c) => c.id === node.id);
            if (!concept) return;
            playPortalWarpSfx();
            setSelectedId(concept.id);
            setSectorId(concept.sectorId);
            holdZoomFor(concept.id);
            setBranchId(concept.id);
            setExpanded((s) => new Set(s).add(concept.id));
          }}
          onPaneClick={() => {
            setDetailBranchId(null);
            setOpenMemoryId(null);
            onDismissMemory?.();
            if (!composing) setSelectedId(branchId);
          }}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          fitView
          fitViewOptions={{ padding: 0.18 }}
          minZoom={0.1}
          maxZoom={2.2}
          zoomOnScroll
          zoomOnPinch
          zoomOnDoubleClick={false}
          panOnDrag
          panOnScroll={false}
          preventScrolling
          colorMode="dark"
          proOptions={{ hideAttribution: false }}
          nodesConnectable={false}
          deleteKeyCode={null}
        >
          <Background variant={BackgroundVariant.Dots} gap={28} size={1} color="rgb(136 187 216 / 18%)" />
          {!searchFocus && <FitOnResize holdRef={zoomHold} viewKey={`${sectorId}|${branchId}`} />}
          <SearchFocus target={searchFocus} />
          <ViewportProbe target={viewportRef} />
          <KeepVisible nodeId={detail.expanded ? detail.branchId : null} panelPx={panelPx} />
          {controlSlot && createPortal(<Controls orientation="horizontal" showInteractive={false} fitViewOptions={{ padding: 0.18 }} />, controlSlot)}
          <MiniMap
            position="bottom-right"
            pannable
            zoomable
            nodeColor={(n) => {
              if (n.type === "me" || n.type === "sector") return "var(--color-highlight)";
              if (n.type === "concept") return "var(--color-primary)";
              const kind = (n.data as { kind?: keyof typeof KIND_COLOR }).kind;
              return kind ? KIND_COLOR[kind] : "var(--color-learning)";
            }}
            maskColor="rgb(0 23 28 / 55%)"
          />
        </ReactFlow>
      )}
      </div>

      {showFlow && detailBranch && selectedConcept && !composing && !editing && !editingSector && !sortAsk ? (
        <BranchDetailOverlay
          branch={detailBranch}
          expanded={detail.expanded}
          onToggle={() => setDetail((d) => toggleDetail(d))}
          onClose={() => setDetailBranchId(null)}
          onPanelHeight={setPanelPx}
        >
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11"
            onClick={() => {
              setActionError(null);
              setComposing(true);
            }}
          >
            <Plus className="size-4" />
            Add sub-branch
          </Button>
          <Button type="button" size="sm" variant="outline" className="min-h-11" onClick={() => setSortAsk(true)}>
            Auto sort
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(selectedConcept)}>
            <span className="truncate">Edit {selectedConcept.name}</span>
          </Button>
        </BranchDetailOverlay>
      ) : null}

      {showFlow && (
        <div className="mesh-footer relative flex h-12 shrink-0 items-end gap-2 px-2 pt-1">
          <div ref={setControlSlot} data-testid="graph-controls" className="shrink-0" />
          {showDetails && selectedConcept && !detail.expanded && (
            <RecordDock
              key={selectedConcept.id}
              pathLabel={recordPath || selectedConcept.name}
              memories={memoriesForBranch(graph.memories, graph.connections, selectedConcept.id)}
              pending={voiceMut.isPending || fileMut.isPending}
              onOpenMemory={onSelectMemory}
              onSave={(input) => {
                voiceMut.mutate({
                  data: {
                    title: input.transcript.slice(0, 80) || "Voice note",
                    body: input.transcript || "Voice note",
                    memoryType: "voice",
                    transcript: input.transcript || null,
                    mediaUrl: input.mediaUrl,
                    mediaMime: input.mediaMime,
                    mediaName: input.mediaName,
                    conceptId: selectedConcept.id,
                  },
                });
              }}
              onSaveNote={(input) => {
                voiceMut.mutate({
                  data: {
                    title: input.title,
                    body: input.body,
                    memoryType: "text",
                    conceptId: selectedConcept.id,
                  },
                });
              }}
              onSaveFile={(item) => fileMut.mutate({ item, conceptId: selectedConcept.id })}
            />
          )}
        </div>
      )}

      {!showFlow && !guide ? (
        <button
          type="button"
          onClick={() => navigate({ to: "/capture" })}
          className="absolute bottom-0 right-3 z-20 flex size-14 items-center justify-center rounded-full bg-highlight text-highlight-foreground shadow-soft md:right-6"
          aria-label="Capture a thought"
        >
          <Plus className="size-6" />
        </button>
      ) : null}

      {composing && sectorId ? (
        <BranchComposer
          sectorId={sectorId}
          sectors={sectors}
          parent={selectedConcept && selectedConcept.id !== SECTOR_HUB ? selectedConcept : null}
          pending={createMut.isPending}
          error={actionError}
          onCancel={() => {
            setComposing(false);
            setActionError(null);
          }}
          onSave={(input) => {
            createMut.mutate({
              data: {
                name: input.name,
                description: input.description,
                parentId: selectedConcept?.id ?? null,
                sectorId,
                emoji: input.emoji,
                color: input.color,
              },
            });
          }}
        />
      ) : null}

      {editing ? (
        <BranchSheet
          branch={editing}
          concepts={graph.concepts}
          sectors={sectors}
          pending={updateMut.isPending || moveMut.isPending || dupMut.isPending || delMut.isPending}
          error={actionError}
          onClose={() => {
            setEditing(null);
            setActionError(null);
          }}
          onSave={(input) =>
            updateMut.mutate({
              data: { id: editing.id, ...input },
            })
          }
          onMove={(input) =>
            moveMut.mutate({
              data: { id: editing.id, parentId: input.parentId, sectorId: input.sectorId },
            })
          }
          onDuplicate={(includeChildren) =>
            dupMut.mutate({ data: { id: editing.id, includeChildren } })
          }
          onDelete={(mode) => delMut.mutate({ data: { id: editing.id, mode } })}
        />
      ) : null}

      {editingSector ? (
        <SectorEditor
          sector={editingSector}
          pending={sectorMut.isPending}
          error={actionError}
          onCancel={() => {
            setEditingSectorId(null);
            setActionError(null);
          }}
          onSave={(input) => {
            const next = sectors.map((s) =>
              s.id === editingSector.id
                ? { ...s, label: input.label, kicker: input.kicker, emoji: input.emoji, color: input.color, named: true }
                : s,
            );
            sectorMut.mutate({ data: { sectors: next } });
          }}
        />
      ) : null}

      {sortAsk ? (
        <div className="clear-bottom-nav absolute inset-x-0 top-0 z-40 grid place-items-end bg-background/55 p-4 md:bottom-0 md:place-items-center" onClick={() => setSortAsk(false)}>
          <div className="max-h-full w-full max-w-sm overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card p-5 shadow-soft" role="dialog" aria-modal="true" aria-labelledby="sort-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="sort-title" className="font-display text-xl">Replace this arrangement?</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Auto sort throws away the positions you dragged and lays only the branches in the view you are looking at under their parent.
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setSortAsk(false)}>
                Cancel
              </Button>
              <Button type="button" disabled={sortMut.isPending} onClick={() => sortMut.mutate()}>
                {sortMut.isPending ? "Sorting…" : "Sort branches"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
