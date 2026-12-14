import { ArrowRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { EmojiGlyph } from "@/components/emoji-glyph";
import { sectorTitle, type BrainSectorId } from "@/lib/brain";
import {
  cardWidthFor,
  clampCard,
  createSectorDockController,
  edgeFade,
  edgeMask,
  metricsLabel,
  resolvePointerMode,
  sectorAccent,
  sectorSummary,
  topTagNames,
  type DockSector,
  type EdgeFade,
} from "@/lib/sector-dock";
import type { Concept } from "@/lib/types";

const FINE_HOVER = "(hover: hover) and (pointer: fine)";
const SPRING = "transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";
const CARD_ID = "sector-dock-card";

function useFineHover() {
  const [fine, setFine] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(FINE_HOVER);
    const apply = () => setFine(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return fine;
}

type CardPos = { left: number; bottom: number; width: number; notch: number };

/**
 * Neural glass sector dock: scrollable lobe pills with a floating overview card.
 * Mouse: hover opens the card and lights the lobe, click enters. Touch: first tap opens
 * and centres the pill, second tap (or "Enter Sector →") enters; a tap elsewhere closes.
 */
export function SectorDock({
  sectors,
  concepts,
  hovered,
  reduced,
  rootRef,
  setHot,
  onEnter,
  clearFab = true,
}: {
  sectors: DockSector[];
  concepts: Concept[];
  /** The lit sector (from the dock or the 3D canvas). */
  hovered: BrainSectorId | null;
  reduced: boolean;
  /** Positioned container the card is placed in (the overview root). */
  rootRef: RefObject<HTMLDivElement | null>;
  setHot: (id: BrainSectorId | null) => void;
  onEnter: (id: BrainSectorId) => void;
  /** Stop short of the round capture button that sits at the dock's right on phones. */
  clearFab?: boolean;
}) {
  const fineHover = useFineHover();
  const [expanded, setExpanded] = useState<BrainSectorId | null>(null);
  const pills = useRef<Record<string, HTMLButtonElement | null>>({});
  const scroller = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const lastPointer = useRef("");
  const keyboard = useRef(false);
  const live = useRef({ setHot, onEnter, reduced });
  live.current = { setHot, onEnter, reduced };

  const ctl = useMemo(
    () =>
      createSectorDockController({
        onExpand: setExpanded,
        setHot: (id) => live.current.setHot(id),
        enter: (id) => live.current.onEnter(id),
        reveal: (id) =>
          pills.current[id]?.scrollIntoView({
            behavior: live.current.reduced ? "auto" : "smooth",
            inline: "center",
            block: "nearest",
          }),
        schedule: (fn, ms) => window.setTimeout(fn, ms),
        cancel: (t) => window.clearTimeout(t as number),
      }),
    [],
  );
  useEffect(() => () => ctl.dispose(), [ctl]);

  const inside = useCallback((node: EventTarget | null) => {
    const n = node as Node | null;
    return Boolean(n && (dockRef.current?.contains(n) || cardRef.current?.contains(n)));
  }, []);

  // A tap or click anywhere else (the 3D canvas, the labels) closes the card.
  useEffect(() => {
    if (!expanded) return;
    const down = (e: PointerEvent) => {
      if (!inside(e.target)) ctl.outside();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [expanded, ctl, inside]);

  // Focus only opens a card when it came from the keyboard, never from a tap.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow")) keyboard.current = true;
      if (e.key === "Escape") ctl.outside();
    };
    const pointer = () => {
      keyboard.current = false;
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", pointer, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, [ctl]);

  const shownId = expanded ?? hovered;
  const [cardId, setCardId] = useState<BrainSectorId | null>(shownId);
  useEffect(() => {
    if (shownId) setCardId(shownId);
  }, [shownId]);
  const cardSector = sectors.find((s) => s.id === (shownId ?? cardId)) ?? null;
  const open = shownId !== null && cardSector !== null;

  const [pos, setPos] = useState<CardPos | null>(null);
  const [fade, setFade] = useState<EdgeFade>({ left: false, right: false });

  const place = useCallback(() => {
    const el = scroller.current;
    if (el) {
      const next = edgeFade(el.scrollLeft, el.scrollWidth, el.clientWidth);
      setFade((f) => (f.left === next.left && f.right === next.right ? f : next));
    }
    const root = rootRef.current;
    const pill = cardSector ? pills.current[cardSector.id] : null;
    if (!root || !pill) return;
    const r = root.getBoundingClientRect();
    const p = pill.getBoundingClientRect();
    const width = cardWidthFor(r.width);
    const { left, notch } = clampCard(p.left + p.width / 2 - r.left, width, r.width);
    const bottom = Math.round(r.bottom - p.top + 10);
    setPos((prev) =>
      prev && prev.left === left && prev.bottom === bottom && prev.width === width && prev.notch === notch
        ? prev
        : { left, bottom, width, notch },
    );
  }, [cardSector, rootRef]);

  useLayoutEffect(place, [place]);
  useEffect(() => {
    const el = scroller.current;
    let frame = 0;
    const queue = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    el?.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(queue);
    if (ro && el) ro.observe(el);
    if (ro && rootRef.current) ro.observe(rootRef.current);
    return () => {
      cancelAnimationFrame(frame);
      el?.removeEventListener("scroll", queue);
      window.removeEventListener("resize", queue);
      ro?.disconnect();
    };
  }, [place, rootRef]);

  const interactive = open && expanded !== null;
  const accent = cardSector ? sectorAccent(cardSector.color) : sectorAccent(null);
  const title = cardSector ? sectorTitle(cardSector) : null;
  const tags = cardSector ? topTagNames(cardSector.topTags) : [];

  return (
    <>
      {cardSector && title && pos ? (
        <div
          ref={cardRef}
          id={CARD_ID}
          role="region"
          aria-label={`${title.anatomy} overview`}
          aria-hidden={!open}
          data-testid="sector-card"
          data-open={open ? "1" : "0"}
          onPointerEnter={(e) => {
            if (e.pointerType === "mouse") ctl.cardEnter();
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") ctl.hoverLeave();
          }}
          className={`neural-card absolute z-30 rounded-2xl p-3.5 text-white backdrop-blur-xl will-change-transform ${SPRING} ${
            open ? "translate-y-0 scale-100 opacity-100" : "pointer-events-none translate-y-2 scale-[0.97] opacity-0"
          } ${interactive ? "pointer-events-auto" : "pointer-events-none"}`}
          style={
            {
              left: pos.left,
              bottom: pos.bottom,
              width: pos.width,
              maxHeight: `calc(100% - ${pos.bottom + 8}px)`,
              overflowY: "auto",
              transformOrigin: `${pos.notch}px 100%`,
              "--accent": accent,
            } as CSSProperties
          }
        >
          <span aria-hidden className="neural-card-bar" />
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 text-xl leading-none">
              <EmojiGlyph value={title.emoji} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-medium uppercase tracking-[0.16em]" style={{ color: accent }}>
                {title.anatomy}
              </p>
              <p className="truncate text-[15px] font-semibold leading-tight">{title.renamed ? title.user : cardSector.kicker}</p>
            </div>
          </div>
          <p className="mt-2 line-clamp-2 text-[12px] leading-snug text-white/75">{sectorSummary(cardSector, concepts)}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-white/85">
              {metricsLabel(cardSector.branchCount, cardSector.memoryCount)}
            </span>
            {tags.map((t) => (
              <span
                key={t}
                className="max-w-[7.5rem] truncate rounded-full border px-2 py-0.5 text-[10.5px] text-white/85"
                style={{ borderColor: `${accent}55`, background: `${accent}1a` }}
              >
                #{t}
              </span>
            ))}
          </div>
          <button
            type="button"
            tabIndex={interactive ? 0 : -1}
            onClick={() => ctl.enterFromCard(cardSector.id)}
            className={`neural-cta mt-3 flex min-h-10 w-full items-center justify-center gap-1.5 rounded-full px-3 text-[12.5px] font-semibold ${SPRING}`}
          >
            Enter Sector <ArrowRight className="size-3.5" />
          </button>
          <span aria-hidden className="neural-card-notch" style={{ left: pos.notch }} />
        </div>
      ) : null}

      <div
        ref={dockRef}
        className={`pointer-events-none absolute bottom-0 left-2 z-20 md:inset-x-auto md:left-1/2 md:w-[min(calc(100%_-_12rem),58rem)] md:-translate-x-1/2 ${
          clearFab ? "right-[4.75rem]" : "right-2"
        }`}
      >
        <div className={`neural-glass pointer-events-auto rounded-2xl p-1 backdrop-blur-xl ${SPRING}`} data-testid="sector-dock">
          <div
            ref={scroller}
            className="no-scrollbar flex snap-x gap-1 overflow-x-auto scroll-px-3 md:justify-center-safe"
            style={{ maskImage: edgeMask(fade), WebkitMaskImage: edgeMask(fade) }}
          >
            {sectors.map((sector) => {
              const t = sectorTitle(sector);
              const lit = shownId === sector.id;
              const isOpen = expanded === sector.id;
              const color = sectorAccent(sector.color);
              return (
                <button
                  key={sector.id}
                  ref={(el) => {
                    pills.current[sector.id] = el;
                  }}
                  type="button"
                  data-sector={sector.id}
                  aria-expanded={isOpen}
                  aria-controls={CARD_ID}
                  aria-label={`${t.anatomy}${t.renamed ? `, ${t.user}` : ""}: ${metricsLabel(sector.branchCount, sector.memoryCount)}`}
                  onPointerDown={(e) => {
                    lastPointer.current = e.pointerType;
                  }}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") ctl.hoverEnter(sector.id);
                  }}
                  onPointerLeave={(e) => {
                    if (e.pointerType === "mouse") ctl.hoverLeave();
                  }}
                  onFocus={(e) => {
                    let visible = keyboard.current;
                    try {
                      visible = visible || e.currentTarget.matches(":focus-visible");
                    } catch {
                      // Older engines without :focus-visible fall back to the keyboard flag.
                    }
                    if (visible) ctl.focus(sector.id);
                  }}
                  onBlur={(e) => {
                    if (inside(e.relatedTarget)) return;
                    if (keyboard.current) ctl.blur();
                  }}
                  onClick={(e) => {
                    const native = e.nativeEvent as Partial<PointerEvent>;
                    const type = lastPointer.current || native.pointerType || "";
                    lastPointer.current = "";
                    ctl.press(sector.id, resolvePointerMode(type, fineHover));
                  }}
                  className={`neural-pill relative flex min-h-11 shrink-0 snap-center items-center gap-2 rounded-xl border px-2.5 py-1 text-left will-change-transform ${SPRING} ${
                    lit ? "-translate-y-0.5 border-white/20 bg-white/[0.1]" : "border-transparent bg-white/[0.03] hover:bg-white/[0.07]"
                  }`}
                  style={{ "--accent": color } as CSSProperties}
                  data-lit={lit ? "1" : "0"}
                >
                  <span aria-hidden className={`neural-dot ${sector.memoryCount > 0 ? "is-live" : ""}`} />
                  <span className="text-[15px] leading-none">
                    <EmojiGlyph value={t.emoji} />
                  </span>
                  <span className="flex flex-col leading-tight">
                    {t.renamed ? (
                      <>
                        <span className="whitespace-nowrap text-[9px] font-medium uppercase tracking-[0.14em] text-white/50">{t.anatomy}</span>
                        <span className="whitespace-nowrap text-[12px] font-semibold text-white">{t.short}</span>
                      </>
                    ) : (
                      <span className="whitespace-nowrap text-[12px] font-semibold text-white/90">{t.anatomy}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
