import { useEffect, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { SECTOR_INSIGHT, sectorTitle, type BrainSector } from "@/lib/brain";
import { EmojiGlyph } from "@/components/emoji-glyph";

/** Voice stays mounted across navigation, including when a voice tool opens a branch. */
export function SectorGuide({
  sector,
  branch,
  voice,
  quickAdd,
  actions,
  details,
}: {
  sector: BrainSector | null;
  branch: boolean;
  voice: ReactNode;
  quickAdd?: ReactNode;
  actions?: ReactNode;
  details?: ReactNode;
}) {
  const [toggle, setToggle] = useState<{ id: string; open: boolean }>();
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const query = matchMedia("(max-height: 700px)");
    const sync = () => setCompact(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const title = sector && !branch ? sectorTitle(sector) : null;
  const insight = sector && title ? SECTOR_INSIGHT[sector.id] : null;
  const open = sector && toggle?.id === sector.id ? toggle.open : !title?.renamed && !compact;

  return (
    <section
      data-testid="sector-header"
      className={
        sector
          ? "flex min-w-0 flex-col gap-2 rounded-2xl border border-violet-300/20 bg-[#06161e]/95 p-2.5 text-white sm:px-4"
          : "min-w-0 flex-1"
      }
    >
      {title && sector && (
        <div className="flex min-w-0 items-center gap-2">
          <h2 data-testid="sector-title" className="min-w-0 flex-1 text-sm font-semibold">
            {title.anatomy} <EmojiGlyph value={title.emoji} />
            {title.renamed && (
              <span className="block truncate text-xs font-normal text-white/70" title={title.user}>
                {title.user}
              </span>
            )}
          </h2>
          <button
            type="button"
            aria-label="Sector ideas"
            aria-expanded={open}
            aria-controls="sector-ideas"
            className="grid size-10 shrink-0 place-items-center rounded-full text-violet-200 hover:bg-white/10"
            onClick={() => setToggle({ id: sector.id, open: !open })}
          >
            <Info className="size-4" />
          </button>
          {quickAdd}
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {voice}
        {details}
        {branch && quickAdd}
      </div>
      {insight && !title?.renamed && (
        <p data-testid="sector-description" className="text-xs text-violet-200">
          {insight.handles}
        </p>
      )}
      {insight && (
        <div
          id="sector-ideas"
          hidden={!open}
          className="space-y-1 text-xs leading-snug text-white/80"
        >
          {title?.renamed && <p className="text-violet-200">{insight.handles}</p>}
          <p>Ways you might use it:</p>
          <ul className="list-disc space-y-0.5 pl-4 marker:text-violet-300">
            {insight.uses.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
          {!title?.renamed && (
            <p className="text-[11px] text-white/60">
              These are ideas, not rules. Name this sector when it means something to you.
            </p>
          )}
        </div>
      )}
      {actions}
    </section>
  );
}
