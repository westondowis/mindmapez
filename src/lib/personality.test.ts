import assert from "node:assert/strict";
import test from "node:test";
import { buildMirroringBlock, formatSamples, mergePhrases, parseDistillation, scrubPII, OWN_VOICE_MEMORY_TYPES } from "./personality.ts";

test("scrubs emails and phone numbers", () => {
  const s = scrubPII("mail bob@x.com or call (303) 555-0187, ref 123456789");
  assert.ok(!/bob@|555|123456789/.test(s));
});
test("samples are labelled with source weight; voice 3x, notes 1x", () => {
  const out = formatSamples([{ text: "locked in", source: "voice" }, { text: "a note", source: "note" }]);
  assert.match(out, /\[voice x3\] locked in/);
  assert.match(out, /\[note x1\] a note/);
});
test("only own-voice memory types are used", () => {
  assert.deepEqual([...OWN_VOICE_MEMORY_TYPES], ["voice", "text"]);
});
test("parses fenced model output and clamps", () => {
  const raw = 'ok ```json\n{"profile":"Short and punchy.","signaturePhrases":[{"phrase":"locked in","context":"approval","weight":4},"slow is smooth"],"verbatimExcerpts":["Call me at 303 555 0187 tomorrow","fine"]}\n```';
  const d = parseDistillation(raw, "t");
  assert.equal(d?.phrases.length, 2);
  assert.ok(!/555/.test(d!.excerpts[0]!.text));
  assert.equal(parseDistillation("nonsense"), null);
});
test("merge keeps heaviest, drops removed", () => {
  const m = mergePhrases([{ phrase: "locked in", context: "", weight: 2 }, { phrase: "yo", context: "", weight: 1 }], [{ phrase: "Locked In", context: "", weight: 3 }], ["yo"]);
  assert.deepEqual(m.map((p) => [p.phrase.toLowerCase(), p.weight]), [["locked in", 5]]);
});
test("mirroring block: off/empty is blank, subtle has one excerpt, natural all", () => {
  const base = { profile: "Direct.", phrases: [{ phrase: "locked in", context: "", weight: 1 }], excerpts: [{ text: "a", sourceType: "voice" as const, capturedAt: "" }, { text: "b", sourceType: "voice" as const, capturedAt: "" }] };
  assert.equal(buildMirroringBlock({ ...base, level: "off" }), "");
  assert.equal(buildMirroringBlock({ ...base, level: "natural", profile: null }), "");
  assert.ok(!buildMirroringBlock({ ...base, level: "subtle" }).includes('"b"'));
  assert.ok(buildMirroringBlock({ ...base, level: "natural" }).includes('"b"'));
});
