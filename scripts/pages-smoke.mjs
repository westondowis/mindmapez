import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";

const browser = await chromium.launch(process.platform === "win32" ? { channel: "chrome" } : {});
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(6000);
  const errors = [],
    writes = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const remote = {
    format: "mindmesh-github",
    version: 1,
    backup: {
      format: "mindmesh-backup",
      version: 1,
      concepts: [{ id: "1", name: "<em>Travel</em>", sectorId: "frontal" }],
      memories: [],
      memoryConcepts: [],
    },
  };
  let sha = "v1";
  await page.route("**/*", async (route) => {
    const req = route.request(),
      u = new URL(req.url());
    if (u.host === "app.test") {
      const file = u.pathname.slice(1) || "index.html";
      if (!["index.html", "styles.css", "github-store.js", "app.js"].includes(file)) return route.abort();
      return route.fulfill({
        body: await readFile("pages/" + file),
        contentType: file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html",
      });
    }
    if (u.host !== "api.github.com") return route.abort();
    if (req.method() === "PUT") {
      writes.push(req.postDataJSON());
      return route.fulfill({ status: 409, json: { message: "revision conflict" } });
    }
    if (!u.pathname.includes("/contents/")) return route.fulfill({ json: { full_name: "test/notes", private: true } });
    if (u.pathname.includes("/empty/")) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { sha, content: Buffer.from(JSON.stringify(remote)).toString("base64") } });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("https://app.test/");
  const connect = async (repo) => {
    await page.click("#open-settings");
    for (const [key, value] of Object.entries({ repo, owner: "test", token: "dummy" })) await page.fill("#" + key, value);
    await page.click("#settings button[type=submit]");
    await page.locator("#settings").waitFor({ state: "hidden" });
    await page.getByText("Connected to test/" + repo, { exact: false }).waitFor();
  };
  await connect("notes");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click('[data-sector="frontal"]');
  await page.getByText("<em>Travel</em>").click();
  await page.fill("#note-body", "<strong>Pending</strong>");
  await page.click("#note button");
  assert.equal(await page.locator("article p").textContent(), "<strong>Pending</strong>");
  await page.getByText(/Upload paused/).waitFor();
  assert.equal(writes.length, 1);
  sha = "v2";
  await page.reload();
  await page.getByText(/Copies differ/).waitFor();
  await page.click('[data-sector="frontal"]');
  await page.click("[data-branch]");
  assert.equal(await page.locator("article p").textContent(), "<strong>Pending</strong>");
  await connect("empty");
  await page.click('[data-sector="frontal"]');
  assert.equal(await page.locator("[data-branch]").count(), 0);
  assert.equal(writes.length, 1);
  assert.deepEqual(errors, []);
  console.log("Pages mobile capture, literal text, conflict, reload and repository isolation passed.");
} finally {
  await browser.close();
}
