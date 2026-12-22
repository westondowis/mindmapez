import { COMPLETION_CUE, CANCEL_CUE, extractKeywords, isSmallTalk, type ReviewAction } from "./voice.ts";

export type ReviewPayload = {
  raw: string;
  keyPoints: string[];
  keywords: string[];
  action: ReviewAction;
  conceptId: string | null;
  conceptName: string | null;
  suggestedName: string | null;
};

export type IngestPlan =
  | {
      ok: true;
      raw: string;
      keyPoints: string[];
      tags: string[];
      action: ReviewAction;
      newName: string;
      suggested: { id: string; name: string } | null;
    }
  | { ok: false; error?: string };

export type TurnDeps = {
  ingest: (raw: string) => Promise<IngestPlan>;
  queue: (payload: ReviewPayload) => Promise<{ ok: boolean; error?: string }>;
  ask: (prompt: string) => Promise<{ ok: boolean; content?: string }>;
  /**
   * Optional hand-off to a connected model ("ask Claude to ..."). Return the reply to speak, or null to let
   * the normal flow continue. Checked before note-taking so long requests are never swallowed as notes.
   */
  route?: (prompt: string) => Promise<string | null>;
  /** Telemetry; failures are ignored. */
  record?: (bargeIn: boolean, keywords: string[]) => Promise<unknown>;
  /** True once if the user interrupted the previous reply (resets itself). */
  consumeBargeIn?: () => boolean;
  onQueued?: () => void;
};

/** Whole-utterance answers to "save it?" / "are you done now?". */
const YES_ANSWER = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|correct|save(?: it| this| that)?|send(?: it)?|store(?: it)?|i'?m done|im done|done|that'?s (?:it|all)|we'?re done)[\s.!,]*$/i;
const NO_ANSWER = /^(?:no|nope|not yet|not done|i'?m not done|add more|more|keep going|continue)\b/i;
const QUESTION_START = /^(?:what|who|when|where|why|how|which|is|are|am|do|does|did|can|could|would|should|tell me|show me|ask)\b/i;

/** A question to answer out loud, not a note to keep. */
export function isQuestion(text: string): boolean {
  return /\?\s*$/.test(text) || QUESTION_START.test(text);
}

/**
 * Turns one spoken transcript into the reply to speak. Dictation is kept as a draft note.
 * After the first note it asks "Do you want to save it?"; after more it asks "Are you done now?".
 * A yes sends the draft to the review queue, never straight to the graph. A failed queue write keeps the draft.
 */
export function createTurnProcessor(deps: TurnDeps) {
  let draft: string[] = [];
  /** What the last reply asked: whether to save the draft, or whether the user is done. */
  let pending: "save" | "done" | null = null;

  async function flush(): Promise<string> {
    pending = null;
    const raw = draft.join(" ").trim();
    draft = [];
    if (!raw) return "There is nothing to store yet. Tell me what to remember.";
    let payload: ReviewPayload = {
      raw,
      keyPoints: [raw.slice(0, 200)],
      keywords: extractKeywords(raw),
      action: "memory",
      conceptId: null,
      conceptName: null,
      suggestedName: null,
    };
    try {
      const plan = await deps.ingest(raw);
      if (plan.ok) {
        payload = {
          raw: plan.raw,
          keyPoints: plan.keyPoints,
          keywords: plan.tags,
          action: plan.action,
          conceptId: plan.suggested?.id ?? null,
          conceptName: plan.suggested?.name ?? null,
          suggestedName: plan.action === "memory" ? (plan.suggested?.name ?? null) : plan.newName,
        };
      }
    } catch {
      // keep the raw-text payload
    }
    try {
      const q = await deps.queue(payload);
      if (!q.ok) throw new Error(q.error ?? "Could not queue that note");
    } catch (error) {
      draft.unshift(raw);
      throw error;
    }
    deps.onQueued?.();
    return payload.conceptName ? `Stored for review under ${payload.conceptName}.` : "Stored for review as a new memory.";
  }

  async function process(text: string): Promise<string> {
    const clean = text.trim();
    if (!clean) throw new Error("Empty transcript");
    const bargeIn = deps.consumeBargeIn?.() ?? false;
    if (CANCEL_CUE.test(clean)) {
      draft = [];
      pending = null;
      return "Okay, I discarded that.";
    }
    if (pending) {
      if (YES_ANSWER.test(clean) || COMPLETION_CUE.test(clean)) return flush();
      if (NO_ANSWER.test(clean)) {
        pending = null;
        return "Okay, keep going.";
      }
      // Anything else is more of the note, handled below.
    } else if (COMPLETION_CUE.test(clean)) {
      return flush();
    }
    if (deps.route) {
      const routed = await deps.route(clean);
      if (routed !== null) {
        void deps.record?.(bargeIn, [])?.catch?.(() => {});
        return routed;
      }
    }
    if (isSmallTalk(clean) || (draft.length === 0 && isQuestion(clean))) {
      void deps.record?.(bargeIn, extractKeywords(clean))?.catch?.(() => {});
      const res = await deps.ask(clean);
      return res.ok && res.content ? res.content : "I could not reach the brain just now.";
    }
    const remember = clean.match(/^(please\s+)?(remember|save|add a memory|note that|i want to remember)\s+(.+)/i);
    const note = remember?.[3] ?? clean;
    const first = draft.length === 0;
    draft.push(note);
    void deps.record?.(bargeIn, extractKeywords(note))?.catch?.(() => {});
    pending = first ? "save" : "done";
    return first ? "Got it. Do you want to save it?" : "Got it. Are you done now?";
  }

  return { process, flush, hasDraft: () => draft.length > 0 };
}
