/**
 * Pure logic behind the brain overview's bottom sector dock: merging server stats into
 * the sectors, the 2-line overview fallback, card clamping, edge fades, pointer mode,
 * and the desktop-hover / mobile-two-tap interaction state machine. No React or DOM,
 * so node tests drive every rule directly.
 */
import { SECTOR_INSIGHT, type BrainSector, type BrainSectorId } from "./brain.ts";
import { sectorDescription, type SectorStats, type SectorTag } from "./sector-stats.ts";

/** Gap kept between the floating card and either edge of the screen. */
export const CARD_MARGIN = 16;
/** Preferred card width; narrower screens shrink it to fit inside the margins. */
export const CARD_WIDTH = 304;
/** Forgiving delay before a mouse-out collapses the card, so the cursor can travel pill → card. */
export const HOVER_GRACE_MS = 150;

export type DockSector = BrainSector & Omit<SectorStats, "id">;

/** Accent per sector colour id (the same ids the sector editor offers). */
const ACCENTS: Record<string, string> = {
  violet: "#a855f7",
  cyan: "#22d3ee",
  gold: "#f9c54b",
  sky: "#38bdf8",
  green: "#4ade80",
  teal: "#2dd4bf",
  rose: "#fb7185",
  slate: "#94a3b8",
};

export function sectorAccent(color: string | null | undefined): string {
  return (color && ACCENTS[color]) || ACCENTS.violet!;
}

type ConceptLite = { id: string; name: string; sectorId: string; parentId: string | null; memoryCount: number };

/**
 * Sectors with their dock context. Uses the server's stats when present; an older
 * cached payload without them still gets exact branch counts from the concepts and a
 * memory count summed from each branch's own links.
 */
export function withSectorStats(
  sectors: BrainSector[],
  stats: SectorStats[] | null | undefined,
  concepts: ConceptLite[],
): DockSector[] {
  const byId = new Map((stats ?? []).map((s) => [s.id, s]));
  return sectors.map((sector) => {
    const s = byId.get(sector.id);
    if (s) {
      return { ...sector, description: s.description, branchCount: s.branchCount, memoryCount: s.memoryCount, topTags: s.topTags };
    }
    const own = concepts.filter((c) => c.sectorId === sector.id);
    return {
      ...sector,
      description: sectorDescription(sector),
      branchCount: own.length,
      memoryCount: own.reduce((n, c) => n + c.memoryCount, 0),
      topTags: [],
    };
  });
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The card's overview line: the user's description, else a concise summary of the
 * sector's active focus (busiest top-level branches, then tags), else what the region does.
 */
export function sectorSummary(
  sector: Pick<DockSector, "id" | "description" | "topTags">,
  concepts: ConceptLite[],
): string {
  const own = sector.description.trim();
  if (own) return own;
  const top = concepts
    .filter((c) => c.sectorId === sector.id && c.parentId === null)
    .sort((a, b) => b.memoryCount - a.memoryCount || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((c) => c.name);
  const tags = sector.topTags.slice(0, 2).map((t) => `#${t.name}`);
  if (top.length && tags.length) return `Focused on ${joinNames(top)}, often tagged ${joinNames(tags)}.`;
  if (top.length) return `Focused on ${joinNames(top)}.`;
  if (tags.length) return `Mostly tagged ${joinNames(tags)}.`;
  return SECTOR_INSIGHT[sector.id].handles;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 Branches · 12 Memories" (singular when 1). */
export function metricsLabel(branchCount: number, memoryCount: number): string {
  return `${plural(branchCount, "Branch", "Branches")} · ${plural(memoryCount, "Memory", "Memories")}`;
}

export function topTagNames(tags: SectorTag[], limit = 3): string[] {
  return tags.slice(0, limit).map((t) => t.name);
}

/** Card width that always leaves `margin` on both sides of the container. */
export function cardWidthFor(containerWidth: number, preferred = CARD_WIDTH, margin = CARD_MARGIN): number {
  return Math.max(0, Math.min(preferred, containerWidth - margin * 2));
}

/**
 * Left edge for a card centred over `anchorX`, clamped so it never crosses the margins.
 * Also returns where the pointer notch sits inside the card (kept off the rounded corners).
 */
export function clampCard(
  anchorX: number,
  cardWidth: number,
  containerWidth: number,
  margin = CARD_MARGIN,
): { left: number; notch: number } {
  const maxLeft = Math.max(margin, containerWidth - margin - cardWidth);
  const left = Math.min(Math.max(anchorX - cardWidth / 2, margin), maxLeft);
  const notch = Math.min(Math.max(anchorX - left, 18), Math.max(18, cardWidth - 18));
  return { left, notch };
}

export type EdgeFade = { left: boolean; right: boolean };

/** Which edges of the scroller hide more pills (and so get a fade). */
export function edgeFade(scrollLeft: number, scrollWidth: number, clientWidth: number, slack = 4): EdgeFade {
  if (scrollWidth - clientWidth <= slack) return { left: false, right: false };
  return { left: scrollLeft > slack, right: scrollLeft + clientWidth < scrollWidth - slack };
}

/** CSS mask for the fades; "none" when nothing is hidden. */
export function edgeMask(fade: EdgeFade, size = 28): string {
  if (!fade.left && !fade.right) return "none";
  const l = fade.left ? `transparent 0, #000 ${size}px` : "#000 0";
  const r = fade.right ? `#000 calc(100% - ${size}px), transparent 100%` : "#000 100%";
  return `linear-gradient(to right, ${l}, ${r})`;
}

export type DockMode = "hover" | "touch";

/**
 * Hover mode (mouse, or keyboard on a fine-pointer device) enters on click; touch and pen
 * use two taps. An empty pointerType (keyboard click) follows the device's capability.
 */
export function resolvePointerMode(pointerType: string | null | undefined, fineHover: boolean): DockMode {
  if (pointerType === "mouse") return "hover";
  if (pointerType === "touch" || pointerType === "pen") return "touch";
  return fineHover ? "hover" : "touch";
}

export type DockTimer = unknown;

export type DockDeps = {
  /** The expanded sector changed (null = collapsed). */
  onExpand: (id: BrainSectorId | null) => void;
  /** Spotlight a lobe in the 3D brain (null clears it). */
  setHot: (id: BrainSectorId | null) => void;
  /** Fly into the sector. */
  enter: (id: BrainSectorId) => void;
  /** Centre the pill in the scroller. */
  reveal: (id: BrainSectorId) => void;
  schedule: (fn: () => void, ms: number) => DockTimer;
  cancel: (timer: DockTimer) => void;
  graceMs?: number;
};

export type DockPress = "entered" | "expanded";

export type SectorDockController = {
  readonly expanded: BrainSectorId | null;
  /** Mouse entered a pill: open its card and light its lobe now. */
  hoverEnter: (id: BrainSectorId) => void;
  /** Mouse left a pill or the card: collapse after the grace delay. */
  hoverLeave: () => void;
  /** Mouse reached the card: keep it open. */
  cardEnter: () => void;
  /** Keyboard focus reached a pill. */
  focus: (id: BrainSectorId) => void;
  /** Keyboard focus left the dock and card. */
  blur: () => void;
  /** Click/tap on a pill. */
  press: (id: BrainSectorId, mode: DockMode) => DockPress;
  /** "Enter Sector →" inside the card. */
  enterFromCard: (id: BrainSectorId) => void;
  /** Tap/click outside the dock and card. */
  outside: () => void;
  dispose: () => void;
};

export function createSectorDockController(deps: DockDeps): SectorDockController {
  const grace = deps.graceMs ?? HOVER_GRACE_MS;
  let expanded: BrainSectorId | null = null;
  let timer: DockTimer | null = null;

  const cancelGrace = () => {
    if (timer !== null) deps.cancel(timer);
    timer = null;
  };
  const expand = (id: BrainSectorId) => {
    cancelGrace();
    if (expanded !== id) {
      expanded = id;
      deps.onExpand(id);
    }
    deps.setHot(id);
  };
  const collapse = () => {
    cancelGrace();
    if (expanded === null) return;
    expanded = null;
    deps.onExpand(null);
    deps.setHot(null);
  };
  const scheduleCollapse = () => {
    cancelGrace();
    if (expanded === null) return;
    timer = deps.schedule(() => {
      timer = null;
      collapse();
    }, grace);
  };
  const enter = (id: BrainSectorId) => {
    cancelGrace();
    if (expanded !== null) {
      expanded = null;
      deps.onExpand(null);
    }
    // Keep the lobe lit while the camera flies in.
    deps.setHot(id);
    deps.enter(id);
  };

  return {
    get expanded() {
      return expanded;
    },
    hoverEnter: expand,
    hoverLeave: scheduleCollapse,
    cardEnter: cancelGrace,
    focus: expand,
    blur: scheduleCollapse,
    press(id, mode) {
      if (mode === "hover" || expanded === id) {
        enter(id);
        return "entered";
      }
      expand(id);
      deps.reveal(id);
      return "expanded";
    },
    enterFromCard: enter,
    outside: collapse,
    dispose: cancelGrace,
  };
}
