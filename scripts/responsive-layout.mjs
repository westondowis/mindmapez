// Run against a local, onboarded test app. Reads existing routes and changes only
// navigation in the ephemeral browser context. Add --webkit for Safari engine QA.
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { checkedUrl } from "./browser-guard.mjs";
import { measureLayout, layoutErrors } from "./browser-smoke-verdict.mjs";

const url = checkedUrl(process.argv[2] || "http://127.0.0.1:8080/");
const safari = process.argv.includes("--webkit");
const sizes = [
  [320, 568],
  [375, 812],
  [390, 844, 59, 34],
  [430, 932, 47, 34],
  [768, 1024, 24, 20],
  [1280, 800],
  [1440, 900],
];
const browser = await (safari
  ? webkit.launch()
  : chromium.launch({
      channel: process.env.CHROME_CHANNEL || undefined,
      args: ["--enable-unsafe-swiftshader"],
    }));
const failures = [];
let count = 0;
try {
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  });
  page.setDefaultTimeout(15000);
  async function resize([width, height, top = 0, bottom = 0]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(
      ([t, b]) => {
        document.documentElement.style.setProperty("--safe-top", t + "px");
        document.documentElement.style.setProperty("--safe-bottom", b + "px");
      },
      [top, bottom],
    );
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await page.waitForFunction(() => {
      const nav = document.querySelector('[data-testid="bottom-nav"]');
      if (!nav) return false;
      const box = nav.getBoundingClientRect();
      const measured = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bottom-nav-h"));
      return innerWidth < 768 ? box.height > 0 && measured > 0 : !box.height && measured === 0;
    });
    await page.waitForTimeout(250);
  }
  async function check(name) {
    const sample = await page.evaluate(measureLayout);
    const errors = layoutErrors(sample);
    const { width, groups } = sample;
    if (
      groups.tabs.length &&
      groups.tabs.some(
        (tab) => tab.bottom > sample.height - (width === 390 || width === 430 ? 34 : 0) + 1,
      )
    )
      errors.push("home indicator overlaps tab");
    if (width < 768 && groups.tabs.length !== 7) errors.push("missing mobile tabs");
    if (width >= 768 && groups.tabs.length) errors.push("duplicate navigation");
    if (errors.length) console.log(name, width, errors);
    if (errors.length) failures.push({ name, width, errors });
    count++;
  }
  for (const path of [
    "dashboard",
    "capture",
    "search",
    "assistant",
    "review",
    "settings",
    "connectors",
    "tags",
    "timeline",
    "reflect",
  ]) {
    await page.goto(new URL("/" + path, url).href, { waitUntil: "domcontentloaded" });
    await page.locator("main h1").first().waitFor();
    if (path === "dashboard") await page.getByTestId("suggested-list").waitFor();
    for (const size of sizes) {
      await resize(size);
      await check(path);
    }
    console.log(path, count);
  }
  for (const id of ["occipital", "frontal", null]) {
    await page.evaluate(
      (sectorId) =>
        localStorage.setItem(
          "mindmesh.brain-nav",
          JSON.stringify({ sectorId, branchId: null, expanded: [] }),
        ),
      id,
    );
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByTestId("voice-trigger").waitFor();
    await page.locator(id ? ".react-flow__node-sector" : "[data-testid=sector-dock]").waitFor();
    for (const size of sizes) {
      await resize(size);
      if (!id) {
        // WebGL recompilation may span multiple frames in a software WebKit renderer.
        await page.waitForFunction(() => {
          const canvas = document.querySelector("canvas");
          const frame = document.querySelector('[data-testid="graph-canvas-frame"]');
          return (
            canvas &&
            frame &&
            Math.abs(canvas.clientWidth - frame.clientWidth) < 2 &&
            document.querySelector('[data-hot][style*="translate"]')
          );
        });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
      }
      await check(id || "overview");
      if (!id) continue;
      assert.equal(await page.getByTestId("graph-controls").locator("button").count(), 3);
      assert.ok((await page.getByTestId("mesh-header").boundingBox()).y >= (size[2] || 0));
      const row = await page.getByTestId("sector-title").boundingBox();
      const voice = await page.getByTestId("voice-trigger").boundingBox();
      assert.ok(voice.y >= row.y + row.height, "voice must follow title");
      const description = (await page.getByTestId("sector-description").count())
        ? await page.getByTestId("sector-description").boundingBox()
        : null;
      if (description)
        assert.ok(description.y >= voice.y + voice.height, "voice must precede description");
      if (id === "occipital" && [320, 375, 390, 768, 1280].includes(size[0])) {
        await page.getByTestId("quick-add").click();
        const menu = page.getByTestId("quick-add-menu");
        await menu.waitFor();
        await page.waitForTimeout(120);
        const box = await menu.boundingBox();
        const nav = await page.getByTestId("bottom-nav").boundingBox();
        if (
          box.x < 0 ||
          box.x + box.width > size[0] + 1 ||
          box.y < (size[2] || 0) ||
          box.y + box.height > (nav?.y ?? size[1]) + 1
        )
          failures.push({ name: "quick-add", size, box });
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Sector ideas" }).click();
        await page.waitForTimeout(250);
        await check("sector ideas");
        await page.getByRole("button", { name: "Sector ideas" }).click();
        await page.getByTestId("mesh-navigation").getByRole("button", { name: "Search" }).click();
        await page.getByRole("dialog").waitFor();
        await page.getByRole("button", { name: "Close graph search" }).click();
      }
    }
    // If the fixture includes a primary branch, exercise its breadcrumbs,
    // memory labels and return portal at every breakpoint too.
    const primary = page.locator(".react-flow__node-concept").first();
    if (id && (await primary.count())) {
      await primary.dblclick({ delay: 60 });
      await page.getByRole("navigation", { name: "Location" }).waitFor();
      for (const size of sizes) {
        await resize(size);
        await check(id + " branch");
      }
    }
    console.log(id || "overview", count);
  }
  assert.deepEqual(failures, []);
  console.log(safari ? "WebKit" : "Chromium", count, "layout checks passed");
} finally {
  await browser.close();
}
