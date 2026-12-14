import { createHash } from "node:crypto";
export function normalizeBodyText(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizedBodyTextHash(text) {
  return createHash("sha256").update(normalizeBodyText(text)).digest("hex");
}

const IDENTITY_PREFIX_LEN = 64;

export function bodyTextPrefix(text) {
  return normalizeBodyText(text).slice(0, IDENTITY_PREFIX_LEN);
}
export function parseSmokeArgs(argv, env = {}) {
  const positional = [];
  let baseline = env.BROWSER_SMOKE_BASELINE || "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--baseline") {
      const value = argv[++i];
      if (!value) return { error: "--baseline requires a path to a prior verdict JSON" };
      baseline = value;
    } else if (arg.startsWith("--baseline=")) {
      const value = arg.slice("--baseline=".length);
      if (!value) return { error: "--baseline requires a path to a prior verdict JSON" };
      baseline = value;
    } else if (arg.startsWith("--")) {
      return { error: `unknown flag: ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  return {
    url: positional[0] || "http://127.0.0.1:8080/",
    outPng: positional[1] || "/workspace/screenshots/app-builder-preview.png",
    baseline,
  };
}
export function derivedPaths(outPng) {
  const base = outPng.replace(/\.png$/i, "");
  return { mobilePng: `${base}-mobile.png`, verdictJson: `${base}.json` };
}

const TRIVIAL_LEN_DELTA = 20;
const TRIVIAL_LEN_RATIO = 0.1;
const COLLAPSE_RATIO = 0.5;
export function compareToBaseline(current, baseline) {
  const entries = Object.entries(current?.viewports ?? {});
  if (entries.length === 0) {
    return {
      divergesFromBaseline: true,
      reasons: ["current verdict has no viewport data"],
    };
  }
  const reasons = [];
  const baseViewports = baseline?.viewports ?? {};
  for (const [name, cur] of entries) {
    const base = baseViewports[name];
    if (!base) {
      reasons.push(`${name}: no baseline data for this viewport`);
      continue;
    }
    if (cur.status !== base.status) {
      reasons.push(`${name}: HTTP status changed ${base.status} -> ${cur.status}`);
    }
    if (base.title !== undefined && cur.title !== undefined && cur.title !== base.title) {
      reasons.push(`${name}: title changed ("${base.title}" -> "${cur.title}")`);
    }
    if (base.hasCanvas && !cur.hasCanvas) {
      reasons.push(`${name}: canvas disappeared`);
    }
    if (cur.horizontalOverflow && !base.horizontalOverflow) {
      reasons.push(`${name}: horizontal overflow appeared`);
    }
    const baseErrs = (base.consoleErrors?.length ?? 0) + (base.pageErrors?.length ?? 0);
    const curErrs = (cur.consoleErrors?.length ?? 0) + (cur.pageErrors?.length ?? 0);
    if (curErrs > 0 && baseErrs === 0) {
      reasons.push(`${name}: console/page errors appeared (${curErrs})`);
    }
    const baseLen = base.bodyTextLen ?? 0;
    const curLen = cur.bodyTextLen ?? 0;
    if (baseLen > 0 && curLen < baseLen * COLLAPSE_RATIO) {
      reasons.push(`${name}: body text collapsed (${baseLen} -> ${curLen} chars)`);
    } else if (cur.bodyTextHash !== base.bodyTextHash) {
      if (Math.abs(curLen - baseLen) > Math.max(TRIVIAL_LEN_DELTA, baseLen * TRIVIAL_LEN_RATIO)) {
        reasons.push(`${name}: body text changed (${baseLen} -> ${curLen} chars, hash mismatch)`);
      } else if (
        base.bodyTextPrefix !== undefined &&
        cur.bodyTextPrefix !== undefined &&
        cur.bodyTextPrefix !== base.bodyTextPrefix
      ) {
        reasons.push(`${name}: body text replaced (similar length, page start changed)`);
      }
    }
  }
  return { divergesFromBaseline: reasons.length > 0, reasons };
}
export function baselineComparison(current, rawText) {
  let baseline;
  try {
    baseline = JSON.parse(rawText);
  } catch {
    return { divergesFromBaseline: true, reasons: ["baseline unreadable: invalid JSON"] };
  }
  if (
    baseline === null ||
    typeof baseline !== "object" ||
    Array.isArray(baseline) ||
    baseline.viewports === null ||
    typeof baseline.viewports !== "object" ||
    Array.isArray(baseline.viewports)
  ) {
    return { divergesFromBaseline: true, reasons: ["baseline unreadable: not a verdict object"] };
  }
  return compareToBaseline(current, baseline);
}
export function exitCodeFor(viewports) {
  const list = Object.values(viewports ?? {});
  if (list.length === 0) return 1;
  if (list.some((v) => (v.status ?? 0) >= 400 || (v.status ?? 0) === 0)) return 1;
  if (list.some((v) => (v.consoleErrors?.length ?? 0) > 0 || (v.pageErrors?.length ?? 0) > 0)) {
    return 2;
  }
  if (list.some((v) => v.horizontalOverflow || v.layoutErrors?.length)) return 3;
  return 0;
}

// Serializable so both smoke tests and the full route audit can use page.evaluate.
// Compare siblings in the same layer. A menu covering its backdrop is intentional.
export function measureLayout() {
  const visible = (e) =>
    e.getClientRects().length &&
    getComputedStyle(e).visibility !== "hidden" &&
    getComputedStyle(e).opacity !== "0";
  const all = (selector) => [...document.querySelectorAll(selector)].filter(visible);
  const boxes = (selector, clipScroll = false) =>
    all(selector).map((e) => {
      let { left, top, right, bottom } = e.getBoundingClientRect();
      // A scrolled-off suggestion still has a DOM box behind the composer.
      // Test only its visible intersection with each scrolling ancestor.
      if (clipScroll) {
        for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
          const style = getComputedStyle(p);
          if (["auto", "scroll"].includes(style.overflowY)) {
            const rect = p.getBoundingClientRect();
            top = Math.max(top, rect.top);
            bottom = Math.min(bottom, rect.bottom);
          }
        }
      }
      return {
        left,
        top,
        right,
        bottom,
        name:
          e.dataset.testid ||
          e.getAttribute("aria-label") ||
          e.innerText?.slice(0, 28) ||
          e.tagName,
      };
    });
  const tabs = boxes('[data-testid="bottom-nav"] a');
  return {
    width: innerWidth,
    height: innerHeight,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    clipped: all("[data-tab-label]")
      .filter(
        (e) => e.scrollWidth > e.clientWidth + 1 || e.offsetWidth > e.parentElement.clientWidth + 1,
      )
      .map((e) => e.textContent),
    groups: {
      tabs,
      pageActions: boxes(
        "main.app-page :is(button, a[href], input:not([type=hidden]), textarea, select)",
        true,
      ).filter((box) => box.bottom > box.top && box.bottom > 0 && box.top < innerHeight),
      chrome: boxes(
        '[data-testid="mesh-header"], [data-testid="graph-canvas-frame"], [data-testid="graph-controls"], [data-testid="bottom-nav"]',
      ),
      toolbar: boxes('[data-testid="mesh-navigation"] button'),
      sector: boxes(
        '[data-testid="sector-title"], [data-testid="quick-add"], [aria-label="Sector ideas"], [data-testid="voice-trigger"], [data-testid="sector-description"], #sector-ideas, [data-testid="sector-actions"] button',
      ),
      overview: boxes(
        '[data-hot], .brain-ctrl, [data-testid="sector-dock"], [aria-label="Capture a thought"]',
      ),
      zoom: boxes('[data-testid="graph-controls"] button'),
      nodes: boxes(
        ".react-flow__node-concept, .react-flow__node-sector, .react-flow__node-portal, .react-flow__node-memory p.truncate",
      ),
    },
  };
}

export function layoutErrors({ width, height, groups, clipped = [], overflow }) {
  const errors = clipped.map((name) => "clipped tab: " + name);
  if (overflow) errors.push("document overflow");
  const frame = groups.chrome?.find((box) => box.name === "graph-canvas-frame");
  for (const [group, boxes] of Object.entries(groups)) {
    const bounds = (group === "nodes" && frame) || {
      left: 0,
      top: 0,
      right: width,
      bottom: height,
    };
    for (const [i, a] of boxes.entries()) {
      // The header scrolls vertically on short screens and with large text.
      const scrolls = group === "sector" || group === "toolbar" || group === "pageActions";
      if (
        a.left < bounds.left - 1 ||
        a.right > bounds.right + 1 ||
        (!scrolls && (a.top < bounds.top - 1 || a.bottom > bounds.bottom + 1))
      )
        errors.push(group + " outside bounds: " + a.name);
      for (const b of boxes.slice(i + 1)) {
        if (
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
        )
          errors.push(group + " collision: " + a.name + " / " + b.name);
      }
    }
  }
  return errors;
}
