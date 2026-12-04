import { BaseEdge, type EdgeProps } from "@xyflow/react";
import { branchEdgePath } from "@/lib/branch-edge";

const still = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Branch connector: leaves the parent downward and enters the child from above (never peels upward). */
export function BranchFlowEdge({ id, sourceX, sourceY, targetX, targetY, style, data }: EdgeProps) {
  const d = branchEdgePath({ x: sourceX, y: sourceY }, { x: targetX, y: targetY });
  const pulse = (data as { pulse?: boolean } | undefined)?.pulse && !still();
  return (
    <>
      <BaseEdge id={id} path={d} style={style} />
      {pulse ? (
        <circle r="3" fill="#e0f7ff" style={{ filter: "drop-shadow(0 0 4px #38bdf8)" }}>
          <animateMotion dur="2.2s" repeatCount="indefinite" path={d} />
        </circle>
      ) : null}
    </>
  );
}
