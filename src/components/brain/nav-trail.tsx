import type { ReactNode } from "react";
import { ChevronRight, ArrowUp, CornerUpLeft } from "lucide-react";
import type { Crumb } from "@/lib/brain";
import { Button } from "@/components/ui/button";

export function NavTrail({
  crumbs,
  onCrumb,
  onBack,
  onOverview,
  search,
}: {
  search?: ReactNode;
  crumbs: Crumb[];
  onCrumb: (crumb: Crumb) => void;
  onBack: () => void;
  onOverview: () => void;
}) {
  // The sector card names the current sector. Only show a path below that level.
  const path = crumbs.length > 2 ? crumbs.slice(1) : [];
  return (
    <div
      data-testid="mesh-navigation"
      className="flex min-w-0 flex-wrap items-center gap-1 text-xs"
    >
      {search}
      {crumbs.length > 1 && (
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-10 gap-1 px-1.5 sm:px-3"
            onClick={onBack}
            aria-label="Back"
          >
            <CornerUpLeft className="size-4" /> Back
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-10 gap-1 px-1.5 sm:px-3"
            onClick={onOverview}
            aria-label="Up to Brain Overview"
          >
            <ArrowUp className="size-4" /> Brain Overview
          </Button>
        </>
      )}
      {path.length > 0 && (
        <nav
          aria-label="Location"
          className="flex min-w-0 basis-full flex-wrap items-center gap-1 sm:flex-1"
        >
          {path.map((crumb, i) => (
            <span key={crumb.id} className="flex min-w-0 max-w-full items-center">
              {i > 0 && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
              <button
                type="button"
                title={crumb.label}
                aria-current={i === path.length - 1 ? "page" : undefined}
                onClick={() => onCrumb(crumb)}
                className="max-w-[min(10rem,39vw)] truncate rounded-md px-2 py-1.5 text-muted-foreground hover:bg-secondary aria-[current]:bg-secondary aria-[current]:text-foreground"
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </nav>
      )}
    </div>
  );
}
