import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { loadMindFromDrive, saveMindToDrive } from "@/lib/server/drive-backup";

type Action = "save" | "load";
type Failure = { ok: false; error: string; loginRequired?: boolean; loginUrl?: string };

/**
 * Google Drive backup. When Drive is not connected, the card shows a one-tap Connect button that opens the
 * Google sign-in in a popup (not a page redirect). When the user returns to this tab, the action they tapped
 * is retried once, so they never have to tap twice.
 */
export function DriveBackupCard() {
  const qc = useQueryClient();
  const [connectUrl, setConnectUrl] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const pending = useRef<Action | null>(null);

  const save = useMutation({
    mutationFn: () => saveMindToDrive(),
    onSuccess: (result) => handle("save", result),
    onError: () => toast.error("Could not reach Google Drive."),
  });
  const load = useMutation({
    mutationFn: () => loadMindFromDrive(),
    onSuccess: async (result) => {
      if (!result.ok) return handle("load", result);
      setConnectUrl(null);
      await qc.invalidateQueries();
      toast.success(`Restored ${result.summary.branchCount} branches and ${result.summary.memoryCount} memories.`);
    },
    onError: () => toast.error("Could not reach Google Drive."),
  });
  const busy = save.isPending || load.isPending;

  function handle(action: Action, result: { ok: true; created?: boolean } | Failure) {
    if (result.ok) {
      setConnectUrl(null);
      setConnecting(false);
      pending.current = null;
      if (action === "save") {
        toast.success(result.created ? "Saved MindMesh.json to Google Drive" : "Overwrote MindMesh.json in Google Drive");
      }
      return;
    }
    if (result.loginRequired) {
      pending.current = action;
      setConnectUrl(result.loginUrl || "");
      toast.message("Connect Google Drive to continue.");
      return;
    }
    toast.error(result.error);
  }

  // Retry the tapped action once when the user comes back from the Google sign-in.
  useEffect(() => {
    if (!connectUrl) return;
    const onFocus = () => {
      const action = pending.current;
      if (!action) return;
      pending.current = null;
      setConnecting(false);
      if (action === "save") save.mutate();
      else load.mutate();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connectUrl]);

  function connect() {
    if (!connectUrl) return;
    setConnecting(true);
    const popup = window.open(connectUrl, "_blank", "noopener,noreferrer");
    if (!popup) {
      // Pop-up blocked (common on iPhone): fall back to opening it in this tab.
      window.location.assign(connectUrl);
    }
  }

  return (
    <section className="mt-4 rounded-xl border border-highlight/40 bg-card p-5">
      <h2 className="font-display text-xl">Google Drive</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        One file, named MindMesh.json. Save overwrites that same file. No token to paste.
      </p>

      {connectUrl !== null && (
        <div className="mt-4 rounded-lg border border-border p-4">
          <p className="text-sm">Google Drive is not connected yet. Connect once, then your save or load continues automatically.</p>
          <Button type="button" className="mt-3 min-h-11 w-full" onClick={connect} disabled={!connectUrl || connecting}>
            {connecting ? "Waiting for Google…" : "Connect Google Drive"}
          </Button>
          {!connectUrl && <p className="mt-2 text-xs text-muted-foreground">The connect link is missing. Reload the page and try again.</p>}
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : "Save to Google Drive"}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => load.mutate()}>
          {load.isPending ? "Loading…" : "Load from Google Drive"}
        </Button>
      </div>
    </section>
  );
}
