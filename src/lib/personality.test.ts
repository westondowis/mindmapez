import assert from "node:assert/strict";
import test from "node:test";
import {
  avoidedPhrases,
  buildMirroringBlock,
  buildStyleProfile,
  isQuotable,
  parseStoredProfile,
  pickQuotes,
  analyzeTraits,
  scrubPII,
  selectStyleSamples,
  splitSentences,
  traitRows,
  type StyleSample,
} from "./personality.ts";

/** Narrow a nullable result for the rest of a test; throws with a clear message instead of a type trick. */
function must<T>(v: T | null | undefined): T {
  if (v == null) throw new Error("expected a profile");
  return v;
}

const voice = (text: string): StyleSample => ({ text, source: "voice" });
const chat = (text: string): StyleSample => ({ text, source: "chat" });

const PUNCHY: StyleSample[] = [
  voice("Lock it in. Ship it today. No more loops."),
  voice("Call them now. Book the walk. Keep it simple."),
  chat("Stop waiting. Make the offer. Move on."),
];

const FLOWING: StyleSample[] = [
  chat("I have been turning over the listing for the house on the corner, and I want to walk through the numbers with you before we commit to anything at all."),
  chat("The buyer asked about the roof and the timing of the closing, and I think we can answer both of those questions well if we sit down together this week."),
  chat("Our lender needs the updated statements and the signed disclosures before the appraisal can be scheduled, so the next few days matter more than usual for the file."),
];

test("scrubs emails and phone numbers", () => {
  const s = scrubPII("mail bob@x.com or call (303) 555-0187, ref 123456789");
  assert.ok(!/bob@|555|123456789/.test(s));
});

test("splitSentences keeps whole sentences and drops empty fragments", () => {
  assert.deepEqual(splitSentences("One thing. Another?! And a last one."), ["One thing.", "Another?!", "And a last one."]);
  assert.deepEqual(splitSentences("   "), []);
});

test("imported samples are dropped unless the user opted in", () => {
  const raw: StyleSample[] = [voice("Call the buyer today."), { text: "County ordinance section 4 applies to every parcel.", source: "import" }];
  assert.ok(selectStyleSamples(raw, false).every((s) => s.source !== "import"));
  assert.ok(selectStyleSamples(raw, true).some((s) => s.source === "import"));
});

test("selection keeps line breaks (checklists are structure) and scrubs PII", () => {
  const out = selectStyleSamples([voice("Plan:\n- call 303 555 0187\n- send the form")], false);
  assert.equal(out.length, 1);
  assert.match(out[0]!.text, /\n- /);
  assert.ok(!/555/.test(out[0]!.text));
});

test("cadence: short declaratives read punchy, long sentences read flowing", () => {
  assert.equal(analyzeTraits(PUNCHY).cadence, "punchy");
  assert.ok(analyzeTraits(PUNCHY).fragmentShare >= 0.8);
  assert.equal(analyzeTraits(FLOWING).cadence, "flowing");
});

test("opening and closing patterns come from the first and last sentence of each sample", () => {
  const firstPerson: StyleSample[] = [
    chat("I think the price is right for this block. We can close it fast."),
    chat("I want the honest version before we sign anything. Call me after."),
    chat("I checked the comps again tonight. The numbers hold."),
  ];
  assert.equal(analyzeTraits(firstPerson).opening, "first-person");
  const questions: StyleSample[] = [
    chat("Did the offer come in? Who is the buyer?"),
    chat("Is the inspection done? What did it say?"),
    chat("Should we call them? Or wait a day?"),
  ];
  const t = analyzeTraits(questions);
  assert.equal(t.opening, "question");
  assert.equal(t.closing, "question");
});

test("framing devices are read from structure: contrast, drill, checklist, triad", () => {
  const contrast: StyleSample[] = [chat("It is not about the price, but about the timing."), chat("This is not a sprint, but a steady build."), chat("Not a deal, but a relationship.")];
  assert.ok(analyzeTraits(contrast).framing.includes("contrast"));

  const drill: StyleSample[] = [chat("Do the walk. Do the offer. Do the follow up."), chat("Do the call. Do the paperwork. Do the close."), chat("Plain line here.")];
  assert.ok(analyzeTraits(drill).framing.includes("drill"));

  const triad: StyleSample[] = [chat("We bought milk, eggs, and bread."), chat("They sold hats, shoes, or coats."), chat("Bring pens, paper, and keys.")];
  assert.ok(analyzeTraits(triad).framing.includes("triad"));
});

test("structure, not vocabulary: the same words read differently as prose and as a checklist", () => {
  const prose: StyleSample[] = [
    chat("I locked in the offer after we talked, and the buyer agreed to close fast."),
    chat("Once it was locked in, I called the title company and set the date."),
    chat("Honestly I'm locked in on this one, the numbers work for the family."),
  ];
  const list: StyleSample[] = [
    voice("Status:\n- locked in on the offer\n- call the title company\n- set the date"),
    voice("Plan:\n- locked in the price\n- send the disclosure\n- book the walk"),
    voice("Next:\n- locked in the lender\n- confirm the inspection\n- send the contract"),
  ];
  assert.ok(!analyzeTraits(prose).framing.includes("checklist"));
  assert.ok(analyzeTraits(list).framing.includes("checklist"));
});

test("tone: contractions and slang read casual; long unhedged formal sentences read formal", () => {
  const casual: StyleSample[] = [
    chat("yeah I'm gonna call them. It's kinda late, but we're good!"),
    chat("Don't worry, it's fine. We're on it!"),
    chat("Nah, they're not ready. It's okay, we'll wait."),
  ];
  assert.equal(analyzeTraits(casual).formality, "casual");
  const formal: StyleSample[] = [
    chat("The committee has reviewed the proposal thoroughly and will respond within the allotted timeframe for the full board."),
    chat("Subsequent correspondence will address each of the contingencies identified during the preliminary assessment process."),
    chat("Please direct any further inquiries regarding the transaction to the designated representative of the acquiring party."),
  ];
  assert.equal(analyzeTraits(formal).formality, "formal");
});

test("directness: hedges read hedged, plain instructions read direct", () => {
  const hedged: StyleSample[] = [chat("Maybe we should wait. I think it might be fine."), chat("Probably the buyer is kind of nervous."), chat("I guess we could be patient, perhaps.")];
  assert.equal(analyzeTraits(hedged).directness, "hedged");
  const direct: StyleSample[] = [chat("Call the buyer today. Send the disclosure now."), chat("Walk the house Friday."), chat("Sign the counter by noon.")];
  assert.equal(analyzeTraits(direct).directness, "direct");
});

test("negative rules: stock phrases the user never says are offered; ones they use are not", () => {
  const avoid = avoidedPhrases([voice("Let's delve into the numbers."), chat("Call them now."), chat("Keep it simple.")]);
  assert.ok(!avoid.includes("delve"));
  assert.ok(avoid.length > 0 && avoid.length <= 5);
  assert.ok(avoid.every((p) => p !== "delve"));
});

test("quotes are whole sentences, at most three, one per sample, never truncated or scrubbed placeholders", () => {
  const long = `${"This sentence keeps going and going so that it runs past the readable length limit for a quote ".repeat(3)}.`;
  const samples: StyleSample[] = [
    voice("The buyer called back this morning and said the inspection is fine, so we can move forward with the closing date."),
    chat("Call me at [number] tomorrow about the walk, it matters a lot for the family."),
    chat(long),
    chat("Our lender wants the updated statements before the appraisal is scheduled for next week."),
    chat("We can close on the fifteenth if the title work comes back clean and the seller signs early."),
  ];
  const quotes = pickQuotes(samples);
  assert.ok(quotes.length <= 3);
  for (const q of quotes) {
    assert.ok(isQuotable(q.text));
    assert.match(q.text, /[.!?]$/);
    assert.ok(samples.some((s) => s.text.includes(q.text)), "quote is an exact sentence from a sample");
    assert.ok(!q.text.includes("[number]"));
    assert.ok(q.text.length <= 220);
  }
});

test("a profile needs at least three usable samples", () => {
  assert.equal(buildStyleProfile([voice("Call them now."), chat("Keep it simple.")]), null);
  assert.ok(buildStyleProfile(PUNCHY));
});

test("the summary is concise, names cadence and tone, and carries the negative rules", () => {
  const p = must(buildStyleProfile(PUNCHY, "2026-12-23T00:00:00.000Z"));
  assert.match(p.summary, /Short, punchy sentences/);
  assert.match(p.summary, /tone; (speaks directly|balanced directness|often hedges)\./);
  assert.ok(p.summary.length <= 400, `summary is ${p.summary.length} chars`);
  assert.ok(!/phrases they/i.test(p.summary), "no learned-phrase chips in the summary");
});

test("imported samples never reach the profile unless selected", () => {
  const raw: StyleSample[] = [...PUNCHY, { text: "Reference: the county notice period is thirty days. Attach the exhibit now.", source: "import" }];
  const without = must(buildStyleProfile(selectStyleSamples(raw, false)));
  assert.equal(without.sourceCounts.import, 0);
  assert.ok(without.rawSamples.every((s) => s.source !== "import"));
  assert.ok(without.quotes.every((q) => q.source !== "import"));

  const withImports = must(buildStyleProfile(selectStyleSamples(raw, true)));
  assert.equal(withImports.sourceCounts.import, 1);
});

test("stored profiles round-trip and malformed ones are rejected", () => {
  const p = must(buildStyleProfile(FLOWING, "2026-12-23T00:00:00.000Z"));
  assert.deepEqual(parseStoredProfile(JSON.parse(JSON.stringify(p))), p);
  assert.equal(parseStoredProfile(null), null);
  assert.equal(parseStoredProfile({ summary: "x" }), null);
  assert.equal(parseStoredProfile({ ...p, traits: { ...p.traits, cadence: "wild" } }), null);
});

test("mirroring block: off or unlearned is blank; subtle has one quote; natural has framing and up to three", () => {
  const p = must(buildStyleProfile([
    ...PUNCHY,
    voice("It's not about the price, but about the timing for this family and this block."),
    chat("It's not a sprint, but a steady build we can keep up for the whole quarter."),
  ]));
  assert.equal(buildMirroringBlock({ level: "off", profile: p }), "");
  assert.equal(buildMirroringBlock({ level: "natural", profile: null }), "");

  const subtle = buildMirroringBlock({ level: "subtle", profile: p });
  assert.equal((subtle.match(/^- "/gm) ?? []).length, 1);
  assert.ok(!subtle.includes("Framing they use"));

  const natural = buildMirroringBlock({ level: "natural", profile: p });
  assert.ok((natural.match(/^- "/gm) ?? []).length <= 3);
  assert.match(natural, /Framing they use/);
  assert.match(natural, /Never use these stock phrases/);
  assert.ok(!natural.includes("Phrases they genuinely use"));
});

test("traitRows lays out the structure as six labelled rows, and names the negative rules", () => {
  const p = must(buildStyleProfile(PUNCHY));
  const rows = traitRows(p.traits, p.avoid);
  assert.deepEqual(rows.map((r) => r.label), ["Sentences", "Openings", "Closings", "Framing", "Tone", "Never uses"]);
  assert.match(rows[0]!.value, /punchy/);
  assert.match(rows[5]!.value, /“delve”/);
  assert.equal(traitRows(p.traits, [])[5]!.value, "Nothing flagged");
});
