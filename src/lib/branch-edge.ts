/**
 * Connector geometry for branch trees. The curve leaves the parent heading DOWN and arrives at the child heading
 * DOWN, so it can never shoot upward first or double back. Children above their parent get a straight line.
 */
export type Pt = { x: number; y: number };

export function branchEdgeCurve(s: Pt, t: Pt): { c1: Pt; c2: Pt; straight: boolean } {
  const dy = t.y - s.y;
  if (!(dy > 24)) return { c1: s, c2: t, straight: true };
  const dx = t.x - s.x;
  return { c1: { x: s.x + dx * 0.12, y: s.y + dy * 0.45 }, c2: { x: t.x - dx * 0.12, y: t.y - dy * 0.45 }, straight: false };
}

export function branchEdgePath(s: Pt, t: Pt): string {
  const { c1, c2, straight } = branchEdgeCurve(s, t);
  if (straight) return `M ${s.x} ${s.y} L ${t.x} ${t.y}`;
  return `M ${s.x} ${s.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${t.x} ${t.y}`;
}

/** A saved child position is honoured only when it sits clearly below its parent; otherwise use the tidy row. */
export function childBelowParent(stored: Pt | null, parent: Pt): boolean {
  return !!stored && stored.y >= parent.y + 150;
}
