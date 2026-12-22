import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTurnProcessor, type ReviewPayload } from "./voice-ingest.ts";

function setup() {
  const queued: ReviewPayload[] = [];
  const asked: string[] = [];
  const turns = createTurnProcessor({
    ingest: async () => ({ ok: false }),
    queue: async (p) => (queued.push(p), { ok: true }),
    ask: async (prompt) => (asked.push(prompt), { ok: true, content: "assistant reply" }),
  });
  return { turns, queued, asked };
}

describe("note flow", () => {
  it("a short first dictation is kept, asked about, and not sent to the assistant", async () => {
    const { turns, queued, asked } = setup();
    assert.equal(await turns.process("Call the title company"), "Got it. Do you want to save it?");
    assert.equal(asked.length, 0, "dictation is a note, not a question");
    assert.equal(queued.length, 0, "nothing reaches review until the user says yes");
    assert.equal(turns.hasDraft(), true);
  });

  it("no / add more keeps the first set, then asks whether it is done", async () => {
    const { turns, queued } = setup();
    await turns.process("Please remind me tomorrow at 1105 Blodgett to mail the documents");
    assert.equal(await turns.process("No, add more"), "Okay, keep going.");
    assert.equal(await turns.process("The surveyor needs the signed plat too"), "Got it. Are you done now?");
    assert.equal(await turns.process("Yeah, I'm done"), "Stored for review as a new memory.");
    assert.equal(queued.length, 1);
    assert.match(queued[0]!.raw, /1105 Blodgett/);
    assert.match(queued[0]!.raw, /signed plat/);
  });

  it("save it on the first question sends the note to review", async () => {
    const { turns, queued } = setup();
    await turns.process("Remember the survey is due Friday");
    assert.equal(await turns.process("Save it"), "Stored for review as a new memory.");
    assert.equal(queued[0]!.raw, "the survey is due Friday");
  });

  it("a real question still goes to the assistant", async () => {
    const { turns, asked } = setup();
    assert.equal(await turns.process("What is due on Friday?"), "assistant reply");
    assert.deepEqual(asked, ["What is due on Friday?"]);
  });

  it("a cancel discards the draft", async () => {
    const { turns, queued } = setup();
    await turns.process("Call the title company");
    assert.equal(await turns.process("never mind"), "Okay, I discarded that.");
    assert.equal(turns.hasDraft(), false);
    assert.equal(queued.length, 0);
  });
});
