import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { dismissTagDuplicates, listTagDuplicates, mergeDuplicateTags, type TagDuplicateGroup } from "@/lib/server/tags";
import { cn } from "@/lib/utils";

/**
 * Pops up when the tag list holds spelling variants of the same tag ("real estate" / "real-estate"). Nothing is
 * merged automatically: per group the user picks the primary name and merges, or keeps every spelling.
 */
export function TagDuplicateReview() {
  const qc = useQueryClient();
  const dups = useQuery({ queryKey: ["tag-duplicates"], queryFn: () => listTagDuplicates() });
  const groups = dups.data ?? [];
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>({});

  // Open once per visit as soon as there is something to review.
  useEffect(() => {
    if (!asked && groups.length) {
      setOpen(true);
      setAsked(true);
    }
  }, [asked, groups.length]);
  useEffect(() => {
    if (open && !groups.length) setOpen(false);
  }, [open, groups.length]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["tag-duplicates"] });
    void qc.invalidateQueries({ queryKey: ["tags"] });
    void qc.invalidateQueries({ queryKey: ["tag-relations"] });
    void qc.invalidateQueries({ queryKey: ["connectors"] });
    void qc.invalidateQueries({ queryKey: ["graph"] });
  };
  const merge = useMutation({
    mutationFn: (v: { primaryId: string; mergeIds: string[] }) => mergeDuplicateTags({ data: v }),
    onSuccess: (r) => {
      if (!r.ok) return toast.error(r.error);
      toast.success(`Merged into "${r.name}"`);
      refresh();
    },
    onError: () => toast.error("Could not merge those tags."),
  });
  const keep = useMutation({
    mutationFn: (g: TagDuplicateGroup) => dismissTagDuplicates({ data: { tagIds: g.tags.map((t) => t.id) } }),
    onSuccess: (r) => {
      if (!r.ok) return toast.error(r.error);
      toast.success("Kept as separate tags");
      refresh();
    },
    onError: () => toast.error("Could not save that choice."),
  });

  if (!groups.length) return null;
  const busy = merge.isPending || keep.isPending;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-4 flex min-h-11 w-full items-center justify-between rounded-xl border border-highlight/50 bg-highlight/10 px-4 text-left text-sm"
      >
        <span>
          {groups.length} set{groups.length === 1 ? "" : "s"} of tags may be the same tag spelled differently.
        </span>
        <span className="font-medium text-highlight">Review</span>
      </button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-background/80 p-3 backdrop-blur-sm sm:items-center"
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="tag-dup-title"
            className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-xl"
          >
            <div className="border-b border-border p-4">
              <h2 id="tag-dup-title" className="font-display text-xl">
                Review your tags
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                These look like the same tag with different spelling. Choose which name to keep and merge them, or keep them separate.
                Nothing changes until you decide.
              </p>
            </div>
            <div className="space-y-4 overflow-y-auto p-4">
              {groups.map((g) => {
                const primaryId = picked[g.signature] ?? g.suggestedPrimaryId;
                const primary = g.tags.find((t) => t.id === primaryId) ?? g.tags[0]!;
                return (
                  <fieldset key={g.signature} className="rounded-xl border border-border p-3">
                    <legend className="px-1 text-xs text-muted-foreground">Which name should be the primary?</legend>
                    <div className="space-y-1">
                      {g.tags.map((t) => (
                        <label
                          key={t.id}
                          className={cn(
                            "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2",
                            t.id === primary.id ? "bg-primary/10" : "hover:bg-muted",
                          )}
                        >
                          <input
                            type="radio"
                            name={`dup-${g.signature}`}
                            checked={t.id === primary.id}
                            onChange={() => setPicked((p) => ({ ...p, [g.signature]: t.id }))}
                          />
                          <span className="min-w-0 flex-1 truncate">{t.name}</span>
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {t.occurrenceCount} item{t.occurrenceCount === 1 ? "" : "s"}
                          </span>
                        </label>
                      ))}
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button
                        className="min-h-11"
                        disabled={busy}
                        onClick={() => merge.mutate({ primaryId: primary.id, mergeIds: g.tags.filter((t) => t.id !== primary.id).map((t) => t.id) })}
                      >
                        Merge into &ldquo;{primary.name}&rdquo;
                      </Button>
                      <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => keep.mutate(g)}>
                        Keep {g.tags.length === 2 ? "both" : "all"} as separate
                      </Button>
                    </div>
                  </fieldset>
                );
              })}
            </div>
            <div className="border-t border-border p-3">
              <Button variant="ghost" className="min-h-11 w-full" onClick={() => setOpen(false)}>
                Review later
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
