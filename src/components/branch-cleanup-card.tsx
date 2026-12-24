import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "@/components/settings-row";
import { SheetDialog } from "@/components/sheet-dialog";
import { exportMind } from "@/lib/server/backup";
import { listAutoFiledBranches, removeAutoFiledBranches, type CleanupCandidate } from "@/lib/server/branch-cleanup";

/**
 * Settings row for branches that only hold automatically filed memories. Nothing is removed by default: each branch
 * is opt-in. Before removal, a full backup downloads. Removing a branch only unlinks its memories; they are kept.
 */
export function BranchCleanupRow() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<CleanupCandidate[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = useMutation({
    mutationFn: () => listAutoFiledBranches(),
    onSuccess: (r) => {
      setCandidates(r.candidates);
      setPicked(new Set());
      if (!r.candidates.length) toast.message("No auto-created branches to review.");
    },
    onError: () => toast.error("Could not load branches."),
  });

  const remove = useMutation({
    mutationFn: async (ids: string[]) => {
      // Snapshot first: download the full backup so any removal can be undone by re-importing it.
      const backup = await exportMind();
      const blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mindmesh-before-branch-cleanup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      return removeAutoFiledBranches({ data: { ids } });
    },
    onSuccess: async (r) => {
      toast.success(`Removed ${r.removed.length} branch${r.removed.length === 1 ? "" : "es"}. Memories were kept.`);
      if (r.skipped.length) toast.message(`${r.skipped.length} skipped: they changed since the list loaded.`);
      setOpen(false);
      await qc.invalidateQueries();
    },
    onError: () => toast.error("Removal did not finish. Your backup was downloaded first."),
  });

  function toggle(id: string) {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function openReview() {
    setOpen(true);
    load.mutate();
  }

  const found = candidates?.length ?? 0;

  return (
    <>
      <SettingsRow
        title="Review auto-created branches"
        description="Branches made from earlier uploads. Nothing changes unless you pick them."
        badge={candidates ? `${found} found` : undefined}
        onClick={openReview}
      />
      <SheetDialog open={open} title="Auto-created branches" onClose={() => setOpen(false)}>
        {load.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        {!load.isPending && found === 0 && <p className="text-sm text-muted-foreground">Nothing to review.</p>}
        <ul className="grid gap-2">
          {(candidates ?? []).map((c) => (
            <li key={c.id}>
              <label className="flex min-h-11 cursor-pointer gap-3 rounded-lg border border-border p-3">
                <input type="checkbox" className="mt-1 size-5 shrink-0" checked={picked.has(c.id)} onChange={() => toggle(c.id)} />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {c.name}
                    {c.parentName ? <span className="text-muted-foreground"> · under {c.parentName}</span> : null}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {c.allLinks} memor{c.allLinks === 1 ? "y" : "ies"}
                    {c.memoryTitles.length ? `: ${c.memoryTitles.slice(0, 3).join(", ")}${c.memoryTitles.length > 3 ? "…" : ""}` : ""}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>

        <div className="mt-4 grid gap-2 border-t border-border pt-4">
          <p className="text-xs text-muted-foreground">Your full backup downloads first. Removing a branch keeps its memories and only unlinks them.</p>
          <Button type="button" className="min-h-11" disabled={picked.size === 0 || remove.isPending} onClick={() => remove.mutate([...picked])}>
            {remove.isPending ? "Working…" : picked.size ? `Back up and remove ${picked.size} selected` : "Select branches to remove"}
          </Button>
        </div>
      </SheetDialog>
    </>
  );
}
