import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { AccountSignOut } from "@/components/account-sign-out";
import { AddMemoryTool } from "@/components/add-memory-tool";
import { AppShell } from "@/components/app-shell";
import { BranchCleanupRow } from "@/components/branch-cleanup-card";
import { BrainPersonalityCard } from "@/components/brain-personality";
import { ConfirmAction } from "@/components/confirm-action";
import { DriveBackupCard } from "@/components/drive-backup-card";
import { PageHeader } from "@/components/page-header";
import { RequireAuth } from "@/components/require-auth";
import { SettingsRow } from "@/components/settings-row";
import { SheetDialog } from "@/components/sheet-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { parseMindBackup, summarizeBackup, type BackupSummary, type MindBackup } from "@/lib/backup";
import { importMind } from "@/lib/server/backup";
import { listConnectors } from "@/lib/server/connectors";
import { getGraph } from "@/lib/server/memories";
import { getDashboard, resetSampleMind, setPlan } from "@/lib/server/dashboard";
import { getAccountDraft } from "@/lib/server/persist";
import { useCurrentUser } from "@/lib/auth/use-current-user";
import { syncStatus } from "@/lib/settings-status";
import { FREE_MEMORY_LIMIT } from "@/lib/types";
import { cn, formatRelative } from "@/lib/utils";

export const Route = createFileRoute("/settings")({ component: SettingsRoute });

/** One surface for every settings card: same border, padding and radius. */
const CARD = "rounded-xl border border-border bg-card p-5";

function SettingsRoute() {
  return (
    <RequireAuth>
      <SettingsPage />
    </RequireAuth>
  );
}

/** A labelled group of cards. The kicker names the area; each card title sits one level below it. */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8 first:mt-6">
      <h2 className="px-1 text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">{title}</h2>
      <div className="mt-2 space-y-3">{children}</div>
    </section>
  );
}

function SettingsPage() {
  const user = useCurrentUser();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pendingBackup, setPendingBackup] = useState<{ backup: MindBackup; summary: BackupSummary } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [paste, setPaste] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const q = useQuery({ queryKey: ["dashboard"], queryFn: () => getDashboard() });
  const draft = useQuery({ queryKey: ["account-draft"], queryFn: () => getAccountDraft() });
  const connectors = useQuery({ queryKey: ["connectors"], queryFn: () => listConnectors() });
  const plan = useMutation({
    mutationFn: setPlan,
    onSuccess: async () => {
      await qc.invalidateQueries();
      toast.success("Plan updated");
    },
  });
  const reset = useMutation({
    mutationFn: () => resetSampleMind(),
    onSuccess: async () => {
      await qc.invalidateQueries();
      toast.success("Sample mind restored");
    },
  });
  const imp = useMutation({
    mutationFn: (backup: MindBackup) => importMind({ data: { backup } }),
    onSuccess: async (res) => {
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setPendingBackup(null);
      setPaste("");
      setPasteOpen(false);
      await qc.invalidateQueries();
      const label = `Restored ${res.summary.branchCount} branches and ${res.summary.memoryCount} memories.`;
      if (res.datasetsSkipped > 0) {
        toast.warning(`${label} ${res.datasetsSkipped} dataset(s) could not be restored and were skipped.`);
      } else {
        toast.success(label);
      }
    },
    onError: () => toast.error("Could not restore that backup."),
  });
  const d = q.data;
  const status = syncStatus(draft.data?.lastSavedAt, Date.now());
  const activeAgents = connectors.data?.connectors.filter((c) => c.status === "active" && c.kind !== "model_agent").length;

  async function exportJson() {
    setExporting(true);
    try {
      const graph = await getGraph();
      const payload = {
        format: "mindmesh-export",
        exportedAt: new Date().toISOString(),
        sectors: graph.sectors ?? [],
        concepts: graph.concepts ?? [],
        memories: graph.memories ?? [],
        connections: graph.connections ?? [],
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      a.href = url;
      a.download = `memory_brain_export_${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast.success(`Exported ${payload.concepts.length} branches and ${payload.memories.length} memories.`);
    } catch {
      toast.error("Could not export your mind. Try again.");
    } finally {
      setExporting(false);
    }
  }

  function stageBackup(raw: unknown) {
    const parsed = parseMindBackup(raw);
    if (!parsed.ok) {
      toast.error(parsed.error);
      return;
    }
    setPendingBackup({ backup: parsed.backup, summary: summarizeBackup(parsed.backup) });
  }

  return (
    <AppShell>
      <div className="mx-auto max-w-xl">
        <PageHeader kicker="Account" title="Settings" description="Your mesh, your plan, your data." />

        <Group title="Account">
          <section className={cn(CARD, "flex items-center justify-between gap-3")}>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">{user?.displayName ?? "Signed in"}</p>
              {user?.primaryEmail ? <p className="truncate text-xs text-muted-foreground">{user.primaryEmail}</p> : null}
            </div>
            <AccountSignOut />
          </section>
        </Group>

        <Group title="Brain">
          <BrainPersonalityCard />
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            <SettingsRow
              to="/tags"
              title="Tagging system"
              description="Primary and secondary tags, their tiers, and what connectors may read."
              badge="Primary · Secondary"
            />
            <SettingsRow
              to="/connectors"
              title="Helpers and connectors"
              description="Agents, your own model keys, and apps. Each agent has its own token and scope."
              badge={activeAgents !== undefined ? `${activeAgents} active` : undefined}
            />
            <BranchCleanupRow />
            <SettingsRow
              title="Add memory from another AI"
              description="Paste a reply from any chat app. It is sorted into your Review queue."
              onClick={() => setImportOpen(true)}
            />
          </div>
        </Group>

        <Group title="Sync & backups">
          <section className={CARD}>
            <p role="status" className="flex items-center gap-2 text-sm">
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  status.tone === "ok" ? "bg-primary" : status.tone === "stale" ? "bg-highlight" : "bg-muted-foreground/40",
                )}
              />
              <span className="text-foreground">{status.label}</span>
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              Nodes, layout, voice recordings and transcripts belong to this sign-in. Switching devices restores the same mesh.
            </p>

            <div className="mt-5 border-t border-border pt-5">
              <DriveBackupCard />
            </div>

            <div className="mt-5 space-y-3 border-t border-border pt-5">
              <h3 className="font-display text-base">Backup file</h3>
              <p className="text-sm text-muted-foreground">
                A JSON snapshot of your whole mind: branches, nested maps, recordings, transcripts, tags, and the eight main brain labels.
                Bring it back after a reset or on a new account.
              </p>
              <p className="text-xs text-muted-foreground">
                {d ? `${d.memoryCount} memories · ${d.voiceCount} recordings · ${d.connectionCount} links on this account.` : "Loading counts…"}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" onClick={() => void exportJson()} disabled={exporting}>
                  {exporting ? "Preparing file…" : "Export JSON"}
                </Button>
                <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}>
                  Restore from file
                </Button>
                <Button type="button" variant="ghost" onClick={() => setPasteOpen((v) => !v)}>
                  Paste JSON
                </Button>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  void file.text().then((text) => stageBackup(text));
                }}
              />
              {pasteOpen ? (
                <div>
                  <label className="block text-xs text-muted-foreground" htmlFor="backup-paste">
                    Paste a MindMesh JSON backup
                  </label>
                  <Textarea
                    id="backup-paste"
                    className="mt-1 min-h-28 font-mono text-xs"
                    value={paste}
                    onChange={(e) => setPaste(e.target.value)}
                    placeholder='{ "format": "mindmesh-backup", ... }'
                  />
                  <Button type="button" className="mt-2" variant="secondary" disabled={!paste.trim()} onClick={() => stageBackup(paste)}>
                    Read pasted backup
                  </Button>
                </div>
              ) : null}
              {pendingBackup ? (
                <div className="rounded-lg border border-highlight/50 bg-highlight/10 p-4">
                  <p className="font-display text-lg">Ready to restore {pendingBackup.summary.displayName}</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {pendingBackup.summary.branchCount} branches · {pendingBackup.summary.memoryCount} memories ·{" "}
                    {pendingBackup.summary.voiceCount} recordings
                    {pendingBackup.summary.exportedAt ? ` · exported ${formatRelative(pendingBackup.summary.exportedAt)}` : ""}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    This replaces the mind on this account. Export first if you want to keep what is here now.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button type="button" variant="destructive" disabled={imp.isPending} onClick={() => imp.mutate(pendingBackup.backup)}>
                      {imp.isPending ? "Restoring…" : "Replace my mind"}
                    </Button>
                    <Button type="button" variant="ghost" onClick={() => setPendingBackup(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </section>
        </Group>

        <Group title="Plan">
          <section className={CARD}>
            <p className="text-sm text-muted-foreground">
              Free holds {FREE_MEMORY_LIMIT} memories with the basic mesh. Pro unlocks unlimited capture, the assistant, and advanced search.
            </p>
            <p className="mt-3 text-sm">
              Current: <span className="text-primary">{d?.plan === "pro" ? "Pro" : "Free"}</span>
              {d ? ` · ${d.memoryCount} memories` : null}
            </p>
            <div className="mt-4 flex gap-2">
              {d?.plan === "pro" ? (
                <Button variant="outline" onClick={() => plan.mutate({ data: "free" })}>
                  Switch to Free
                </Button>
              ) : (
                <Button variant="highlight" onClick={() => plan.mutate({ data: "pro" })}>
                  Upgrade to Pro
                </Button>
              )}
            </div>
          </section>
        </Group>

        <Group title="Danger zone">
          <section className={cn(CARD, "border-destructive/40")}>
            <h3 className="font-display text-base">Sample mind</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              Restore the starter network of golf, real estate, family, and mindset memories. This replaces your current mesh for this account.
            </p>
            <div className="mt-4">
              <ConfirmAction
                label="Reset sample mind"
                title="Replace your mesh with the sample mind?"
                description="Your current branches and memories for this account are replaced. Export a backup first if you want to keep them."
                confirmLabel="Replace with sample"
                pending={reset.isPending}
                onConfirm={() => reset.mutate()}
              />
            </div>
          </section>
        </Group>
      </div>

      <SheetDialog open={importOpen} title="Add memory from another AI" onClose={() => setImportOpen(false)}>
        <AddMemoryTool embedded />
      </SheetDialog>
    </AppShell>
  );
}
