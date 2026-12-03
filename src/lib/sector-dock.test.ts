import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultSectors, mergeSectors, SECTOR_INSIGHT, type BrainSectorId } from "./brain.ts";
import {
  CARD_MARGIN,
  HOVER_GRACE_MS,
  cardWidthFor,
  clampCard,
  createSectorDockController,
  edgeFade,
  edgeMask,
  metricsLabel,
  resolvePointerMode,
  sectorAccent,
  sectorSummary,
  topTagNames,
  withSectorStats,
} from "./sector-dock.ts";

/** Fake clock + recorder for the controller. */
function harness() {
  const log: string[] = [];
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const ctl = createSectorDockController({
    onExpand: (id) => log.push(`expand:${id}`),
    setHot: (id) => log.push(`hot:${id}`),
    enter: (id) => log.push(`enter:${id}`),
    reveal: (id) => log.push(`reveal:${id}`),
    schedule: (fn, ms) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    cancel: (t) => {
      timers.delete(t as number);
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  const take = () => log.splice(0, log.length);
  return { ctl, advance, take, pending: () => timers.size };
}

const concept = (id: string, name: string, sectorId: string, memoryCount: number, parentId: string | null = null) => ({
  id,
  name,
  sectorId,
  parentId,
  memoryCount,
});

describe("sector dock: desktop hover", () => {
  test("hover opens the card and lights the lobe immediately", () => {
    const h = harness();
    h.ctl.hoverEnter("frontal");
    assert.deepEqual(h.take(), ["expand:frontal", "hot:frontal"]);
    assert.equal(h.ctl.expanded, "frontal");
  });

  test("mouse-out collapses only after the 150ms grace, and reaching the card keeps it open", () => {
    const h = harness();
    h.ctl.hoverEnter("parietal");
    h.take();
    h.ctl.hoverLeave();
    h.advance(HOVER_GRACE_MS - 1);
    assert.deepEqual(h.take(), [], "still open inside the grace window");
    h.ctl.cardEnter();
    h.advance(1000);
    assert.deepEqual(h.take(), []);
    assert.equal(h.ctl.expanded, "parietal");
    h.ctl.hoverLeave();
    h.advance(HOVER_GRACE_MS);
    assert.deepEqual(h.take(), ["expand:null", "hot:null"]);
    assert.equal(h.ctl.expanded, null);
  });

  test("moving between pills swaps the card without a collapse flash", () => {
    const h = harness();
    h.ctl.hoverEnter("frontal");
    h.ctl.hoverLeave();
    h.ctl.hoverEnter("temporal");
    h.advance(500);
    assert.deepEqual(h.take(), ["expand:frontal", "hot:frontal", "expand:temporal", "hot:temporal"]);
    assert.equal(h.pending(), 0);
  });

  test("click enters right away, closing the card but keeping the lobe lit for the flight", () => {
    const h = harness();
    h.ctl.hoverEnter("occipital");
    h.take();
    assert.equal(h.ctl.press("occipital", "hover"), "entered");
    assert.deepEqual(h.take(), ["expand:null", "hot:occipital", "enter:occipital"]);
    // A click without a prior hover (keyboard on desktop) also enters.
    assert.equal(h.ctl.press("cerebellum", "hover"), "entered");
    assert.deepEqual(h.take(), ["hot:cerebellum", "enter:cerebellum"]);
  });

  test("keyboard focus opens, blur collapses after the grace", () => {
    const h = harness();
    h.ctl.focus("brainstem");
    h.ctl.blur();
    h.advance(HOVER_GRACE_MS);
    assert.deepEqual(h.take(), ["expand:brainstem", "hot:brainstem", "expand:null", "hot:null"]);
  });
});

describe("sector dock: touch two-tap", () => {
  test("first tap expands, centres and lights; it never navigates", () => {
    const h = harness();
    assert.equal(h.ctl.press("cerebellum", "touch"), "expanded");
    assert.deepEqual(h.take(), ["expand:cerebellum", "hot:cerebellum", "reveal:cerebellum"]);
  });

  test("second tap on the same pill enters", () => {
    const h = harness();
    h.ctl.press("cerebellum", "touch");
    h.take();
    assert.equal(h.ctl.press("cerebellum", "touch"), "entered");
    assert.deepEqual(h.take(), ["expand:null", "hot:cerebellum", "enter:cerebellum"]);
  });

  test("tapping another pill moves the card instead of entering", () => {
    const h = harness();
    h.ctl.press("frontal", "touch");
    h.take();
    assert.equal(h.ctl.press("brainstem", "touch"), "expanded");
    assert.deepEqual(h.take(), ["expand:brainstem", "hot:brainstem", "reveal:brainstem"]);
  });

  test("Enter Sector in the card enters", () => {
    const h = harness();
    h.ctl.press("temporal", "touch");
    h.take();
    h.ctl.enterFromCard("temporal");
    assert.deepEqual(h.take(), ["expand:null", "hot:temporal", "enter:temporal"]);
  });

  test("a tap outside collapses and clears the spotlight; with nothing open it does nothing", () => {
    const h = harness();
    h.ctl.outside();
    assert.deepEqual(h.take(), []);
    h.ctl.press("parietal", "touch");
    h.take();
    h.ctl.outside();
    assert.deepEqual(h.take(), ["expand:null", "hot:null"]);
    assert.equal(h.ctl.expanded, null);
  });

  test("dispose cancels a pending grace collapse", () => {
    const h = harness();
    h.ctl.hoverEnter("frontal");
    h.ctl.hoverLeave();
    h.ctl.dispose();
    assert.equal(h.pending(), 0);
  });
});

describe("sector dock: pointer mode", () => {
  test("mouse hovers, touch and pen two-tap, keyboard follows the device", () => {
    assert.equal(resolvePointerMode("mouse", false), "hover");
    assert.equal(resolvePointerMode("touch", true), "touch");
    assert.equal(resolvePointerMode("pen", true), "touch");
    assert.equal(resolvePointerMode("", true), "hover");
    assert.equal(resolvePointerMode(undefined, false), "touch");
    assert.equal(resolvePointerMode(null, true), "hover");
  });
});

describe("sector dock: card clamping", () => {
  test("card width keeps 16px each side on a phone and caps on desktop", () => {
    assert.equal(cardWidthFor(390), 304);
    assert.equal(cardWidthFor(320), 320 - CARD_MARGIN * 2);
    assert.equal(cardWidthFor(20), 0);
  });

  test("a card over the first or last pill never crosses the 16px margins", () => {
    for (const vw of [320, 390, 768, 1280]) {
      const w = cardWidthFor(vw);
      for (const anchor of [0, 10, vw / 2, vw - 10, vw]) {
        const { left } = clampCard(anchor, w, vw);
        assert.ok(left >= CARD_MARGIN, `left ${left} at vw ${vw}`);
        assert.ok(left + w <= vw - CARD_MARGIN + 1e-9, `right ${left + w} at vw ${vw}`);
      }
    }
  });

  test("centres over the pill when there is room, and the notch follows the pill", () => {
    assert.deepEqual(clampCard(640, 300, 1280), { left: 490, notch: 150 });
    const edge = clampCard(30, 300, 390);
    assert.equal(edge.left, 16);
    assert.equal(edge.notch, 18, "notch stays off the rounded corner");
    const right = clampCard(380, 300, 390);
    assert.equal(right.left, 390 - 16 - 300);
    assert.equal(right.notch, 300 - 18);
  });
});

describe("sector dock: edge fades", () => {
  test("fades only the side that hides pills", () => {
    assert.deepEqual(edgeFade(0, 300, 300), { left: false, right: false });
    assert.deepEqual(edgeFade(0, 800, 370), { left: false, right: true });
    assert.deepEqual(edgeFade(200, 800, 370), { left: true, right: true });
    assert.deepEqual(edgeFade(430, 800, 370), { left: true, right: false });
  });

  test("mask is none with nothing hidden, else a gradient on the faded sides", () => {
    assert.equal(edgeMask({ left: false, right: false }), "none");
    assert.equal(edgeMask({ left: false, right: true }), "linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent 100%)");
    assert.equal(edgeMask({ left: true, right: false }), "linear-gradient(to right, transparent 0, #000 28px, #000 100%)");
  });
});

describe("sector dock: data and copy", () => {
  const concepts = [
    concept("w", "Work-Life", "frontal", 6),
    concept("i", "Ideas", "frontal", 2),
    concept("r", "Real-Estate", "frontal", 9, "w"),
    concept("s", "SaaS CRM", "frontal", 4),
    concept("x", "Extra", "frontal", 1),
    concept("f", "Family", "temporal", 3),
  ];

  test("merges server stats, else falls back to concept counts", () => {
    const sectors = defaultSectors();
    const merged = withSectorStats(sectors, [
      { id: "frontal", description: "Deals", branchCount: 5, memoryCount: 12, topTags: [{ name: "deals", tier: "primary" }] },
    ], concepts);
    assert.equal(merged[0]!.branchCount, 5);
    assert.equal(merged[0]!.memoryCount, 12);
    assert.equal(merged[0]!.description, "Deals");
    assert.equal(merged[0]!.anatomy, "Frontal lobe");
    const temporal = merged.find((s) => s.id === "temporal")!;
    assert.equal(temporal.branchCount, 1);
    assert.equal(temporal.memoryCount, 3);
    assert.deepEqual(temporal.topTags, []);
    const none = withSectorStats(sectors, undefined, concepts);
    assert.equal(none[0]!.branchCount, 5);
    assert.equal(none[0]!.memoryCount, 22);
  });

  test("summary uses the description, else the busiest top-level branches and tags, else the region copy", () => {
    const base = { id: "frontal" as BrainSectorId, description: "", topTags: [] };
    assert.equal(sectorSummary({ ...base, description: "  Deals and the CRM " }, concepts), "Deals and the CRM");
    assert.equal(sectorSummary(base, concepts), "Focused on Work-Life, SaaS CRM and Ideas.");
    assert.equal(
      sectorSummary({ ...base, topTags: [{ name: "deals", tier: "primary" }, { name: "script", tier: "secondary" }, { name: "x", tier: "secondary" }] }, concepts),
      "Focused on Work-Life, SaaS CRM and Ideas, often tagged #deals and #script.",
    );
    assert.equal(sectorSummary({ id: "parietal", description: "", topTags: [{ name: "budget", tier: "secondary" }] }, concepts), "Mostly tagged #budget.");
    assert.equal(sectorSummary({ id: "brainstem", description: "", topTags: [] }, concepts), SECTOR_INSIGHT.brainstem.handles);
  });

  test("metrics are singular at 1 and tags cap at 3", () => {
    assert.equal(metricsLabel(1, 1), "1 Branch · 1 Memory");
    assert.equal(metricsLabel(3, 0), "3 Branches · 0 Memories");
    assert.deepEqual(
      topTagNames([
        { name: "a", tier: "primary" },
        { name: "b", tier: "secondary" },
        { name: "c", tier: "secondary" },
        { name: "d", tier: "secondary" },
      ]),
      ["a", "b", "c"],
    );
  });

  test("accent follows the sector colour with violet as the default", () => {
    assert.equal(sectorAccent("sky"), "#38bdf8");
    assert.equal(sectorAccent("violet"), "#a855f7");
    assert.equal(sectorAccent("unknown"), "#a855f7");
    assert.equal(sectorAccent(null), "#a855f7");
    assert.equal(mergeSectors([{ id: "frontal", color: "gold" }])[0]!.color, "gold");
  });
});
