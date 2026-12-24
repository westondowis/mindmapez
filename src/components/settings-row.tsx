import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";

/**
 * One destination in a list: a title, a one-line description, an optional metadata badge and a chevron. It links to
 * a page (`to`) or runs an action (`onClick`, for rows that open a sheet). Rows meet at hairlines inside one card.
 */
export function SettingsRow({
  title,
  description,
  badge,
  to,
  onClick,
}: {
  title: string;
  description: string;
  badge?: string;
  to?: "/tags" | "/connectors";
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{title}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
      </span>
      {badge ? <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">{badge}</span> : null}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </>
  );
  const cls = "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-primary/5 focus-visible:bg-primary/5";
  if (to) {
    return (
      <Link to={to} className={cls}>
        {body}
      </Link>
    );
  }
  return (
    <button type="button" className={cls} onClick={onClick}>
      {body}
    </button>
  );
}
