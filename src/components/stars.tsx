import { Star } from "lucide-react";

export function Stars({
  value,
  onChange,
  size = "sm",
}: {
  value: number;
  onChange?: (n: number) => void;
  size?: "sm" | "md";
}) {
  const cls = size === "md" ? "size-5" : "size-3.5";
  if (!onChange) {
    return (
      <span role="img" aria-label={`${value} out of 5 stars`} className="inline-flex items-center gap-0.5 text-gold">
        {[1, 2, 3, 4, 5].map(n => (
          <Star key={n} className={cls} fill={n <= value ? "currentColor" : "none"} />
        ))}
      </span>
    );
  }
  return (
    <div className="inline-flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onChange(n)}
          className="text-gold"
          aria-label={`${n} star${n === 1 ? "" : "s"}`}
        >
          <Star className={cls} fill={n <= value ? "currentColor" : "none"} />
        </button>
      ))}
    </div>
  );
}
