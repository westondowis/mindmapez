import { test } from "node:test";
import assert from "node:assert/strict";
import { isHtmlDocument, unwrapCodeFence } from "./html-paste.ts";

const page = `<!doctype html>
<html><head><title>Mortgage calc</title></head>
<body><input id="p" value="200000"><button onclick="document.getElementById('p').value='0'">Reset</button></body></html>`;

test("a complete pasted HTML page is detected as an app", () => {
  assert.equal(isHtmlDocument(page), true);
});

test("a fenced code block of a page is detected after unwrapping", () => {
  const fenced = "```html\n" + page + "\n```";
  assert.equal(isHtmlDocument(unwrapCodeFence(fenced)), true);
  assert.equal(unwrapCodeFence(fenced), page);
});

test("a fragment or ordinary prose is not treated as an app", () => {
  assert.equal(isHtmlDocument("<b>hello</b> there, this is a note"), false);
  assert.equal(isHtmlDocument("Call with Yesenia about the Blodgett deal tomorrow at noon."), false);
  assert.equal(isHtmlDocument("<html> unfinished page without closing tags here at all"), false);
});

test("very short text is never an app", () => {
  assert.equal(isHtmlDocument("<html></html>"), false);
});
