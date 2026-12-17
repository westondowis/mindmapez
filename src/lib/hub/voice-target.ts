/** Spoken or typed routing: "ask Claude to poke holes in this" -> { agent: Claude, text: "poke holes in this" }. */
export type TargetableAgent = { id: string; displayName: string };

const LEAD = /^(?:hey\s+|ok(?:ay)?\s+)?(?:ask|tell|check with|run (?:this|it) (?:by|past)|have|let)\s+/i;

function norm(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Longest display-name match wins, so "GPT 5" beats "GPT". */
export function parseModelTarget<A extends TargetableAgent>(
  input: string,
  agents: A[],
): { agent: A; text: string } | null {
  const text = input.trim();
  const m = LEAD.exec(text);
  if (!m || !agents.length) return null;
  const rest = text.slice(m[0].length);
  const ranked = [...agents].sort((a, b) => norm(b.displayName).length - norm(a.displayName).length);
  for (const agent of ranked) {
    const name = norm(agent.displayName);
    if (!name) continue;
    const words = name.split(" ").length;
    const head = norm(rest.split(/\s+/).slice(0, words).join(" "));
    if (head !== name) continue;
    let tail = rest.split(/\s+/).slice(words).join(" ").trim();
    tail = tail.replace(/^(?:to|about|if|whether|for|that|,|:)\s+/i, "").trim() || tail;
    if (!tail) return null;
    return { agent, text: tail };
  }
  return null;
}
