import { useRef, useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { BackupEntry } from "@/lib/drive-backup-core";
import { listMindBackups, loadMindFromDrive, saveMindToDrive } from "@/lib/server/drive-backup";

type Outcome = { ok: boolean; error?: string; loginRequired?: boolean; loginUrl?: string };

/**
 * Google Drive backup. Save overwrites MindMesh.json, or saves a timestamped copy. Restore loads the latest
 * file or any saved copy. When Drive is not connected, a one-tap Connect button opens the Google sign-in in a
 * popup; returning to this tab re-runs the action that was tapped.
 */
export function DriveBackupCard() {
  const qc = useQueryClient();
  const [connectUrl, setConnectUrl] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [backups, setBackups] = useState<BackupEntry[] | null>(null);
  const retry = useRef<(() => void) | null>(null);

  /** Shared result handling: success, a sign-in prompt (remembers the action), or an error message. */
  function handle<R extends Outcome>(result: R, rerun: () => void, onOk: (r: R) => void) {
    if (result.ok) {
      setConnectUrl(null);
      setConnecting(false);
      retry.current = null;
      onOk(result);
      return;
    }
    if (result.loginRequired) {
      retry.current = rerun;
      setConnectUrl(result.loginUrl || "");
      toast.message("Connect Google Drive to continue.");
      return;
    }
    toast.error(result.error || "Google Drive did not respond.");
  }

  const save = useMutation({
    mutationFn: (asNewCopy: boolean) => saveMindToDrive({ data: { asNewCopy } }),
    onSuccess: (result, asNewCopy) =>
      handle(
        result,
        () => save.mutate(asNewCopy),
        (r) => {
          const label = asNewCopy ? "Saved a new copy to Google Drive" : r.created ? "Saved MindMesh.json to Google Drive" : "Overwrote MindMesh.json in Google Drive";
          const notReady = r.datasetsNotReady ?? 0;
          if (notReady > 0) {
            toast.warning(`${label}. ${notReady} dataset(s) were still processing and are not included.`);
          } else {
            toast.success(label);
          }
        },
      ),
    onError: () => toast.error("Could not reach Google Drive."),
  });

  const load = useMutation({
    mutationFn: (fileId?: string) => loadMindFromDrive({ data: { fileId } }),
    onSuccess: (result, fileId) =>
      handle(
        result,
        () => load.mutate(fileId),
        async (r) => {
          setBackups(null);
          await qc.invalidateQueries();
          if ("summary" in r && r.summary) {
            const label = `Restored ${r.summary.branchCount} branches and ${r.summary.memoryCount} memories.`;
            const skipped = "datasetsSkipped" in r ? r.datasetsSkipped : 0;
            if (skipped > 0) {
              toast.warning(`${label} ${skipped} dataset(s) could not be restored and were skipped.`);
            } else {
              toast.success(label);
            }
          }
        },
      ),
    onError: () => toast.error("Could not reach Google Drive."),
  });

  const list = useMutation({
    mutationFn: () => listMindBackups(),
    onSuccess: (result) =>
      handle(result, () => list.mutate(), (r) => {
        setBackups(r.backups);
        if (!r.backups.length) toast.message("No MindMesh backups in Google Drive yet.");
      }),
    onError: () => toast.error("Could not reach Google Drive."),
  });

  const busy = save.isPending || load.isPending || list.isPending;

  // When the user comes back from the Google sign-in, re-run the action they tapped.
  useEffect(() => {
    if (!connectUrl) return;
    const onFocus = () => {
      const run = retry.current;
      if (!run) return;
      retry.current = null;
      setConnecting(false);
      run();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connectUrl]);

  function connect() {
    if (!connectUrl) return;
    setConnecting(true);
    const popup = window.open(connectUrl, "_blank", "noopener,noreferrer");
    if (!popup) {
      // Pop-up blocked (common on iPhone): open it in this tab instead.
      window.location.assign(connectUrl);
    }
  }

  return (
    <section className="mt-4 rounded-xl border border-highlight/40 bg-card p-5">
      <h2 className="font-display text-xl">Google Drive</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        Save overwrites MindMesh.json. Save a copy keeps the old backups too. No token to paste.
      </p>

      {connectUrl !== null && (
        <div className="mt-4 rounded-lg border border-border p-4">
          <p className="text-sm">Google Drive is not connected yet. Connect once, then your action continues automatically.</p>
          <Button type="button" className="mt-3 min-h-11 w-full" onClick={connect} disabled={!connectUrl || connecting}>
            {connecting ? "Waiting for Google…" : "Connect Google Drive"}
          </Button>
          {!connectUrl && <p className="mt-2 text-xs text-muted-foreground">The connect link is missing. Reload the page and try again.</p>}
        </div>
      )}

      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        <Button type="button" className="min-h-11" disabled={busy} onClick={() => save.mutate(false)}>
          {save.isPending ? "Saving…" : "Save to Google Drive"}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => save.mutate(true)}>
          Save a new copy
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => load.mutate(undefined)}>
          {load.isPending ? "Loading…" : "Restore latest"}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => list.mutate()}>
          {list.isPending ? "Looking…" : "Choose a backup"}
        </Button>
      </div>

      {backups !== null && backups.length > 0 && (
        <ul className="mt-4 grid gap-2">
          {backups.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{b.name}</p>
                {b.modifiedTime && <p className="text-xs text-muted-foreground">{new Date(b.modifiedTime).toLocaleString()}</p>}
              </div>
              <Button type="button" size="sm" className="min-h-11 shrink-0" disabled={busy} onClick={() => load.mutate(b.id)}>
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
