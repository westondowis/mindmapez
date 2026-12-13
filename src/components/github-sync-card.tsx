import { useState, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseMindBackup } from "@/lib/backup";
import {
  clearGithubConfig,
  loadGithubConfig,
  readGithubData,
  saveGithubConfig,
  testGithubConnection,
  writeGithubData,
  type GithubConfig,
} from "@/lib/github-store";
import { exportForSync, importMind } from "@/lib/server/backup";

export function GithubSyncCard({ userId }: { userId: string }) {
  const stored = loadGithubConfig(userId);
  const [auto, setAuto] = useState(stored?.auto ?? false);
  const qc = useQueryClient();
  const [owner, setOwner] = useState(stored?.owner ?? "");
  const [repo, setRepo] = useState(stored?.repo ?? "");
  const [branch, setBranch] = useState(stored?.branch ?? "main");
  const [token, setToken] = useState(stored?.token ?? "");
  const [status, setStatus] = useState(
    stored?.pending
      ? "Upload pending. Review before retrying."
      : stored?.savedAt
        ? "Last upload " + stored.savedAt
        : "Not connected.",
  );

  useEffect(() => {
    const report = (e: Event) => setStatus((e as CustomEvent<string>).detail);
    window.addEventListener("mindmesh-github-status", report);
    return () => window.removeEventListener("mindmesh-github-status", report);
  }, []);
  function config(): GithubConfig {
    return {
      owner: owner.trim(),
      repo: repo.trim(),
      branch: branch.trim() || "main",
      token: token.trim(),
      path: "data/app_data.json",
    };
  }

  const test = useMutation({
    mutationFn: async () => testGithubConnection(config()),
    onSuccess: (repoInfo) => {
      setStatus(`Connected to ${repoInfo.fullName} (${repoInfo.defaultBranch}).`);
      toast.success("GitHub accepted the token");
    },
    onError: (err: Error) => {
      setStatus(err.message);
      toast.error(err.message);
    },
  });

  const push = useMutation({
    mutationFn: async () => {
      const cfg = config();
      const info = await testGithubConnection(cfg);
      const backup = await exportForSync({ data: userId });
      const parsed = parseMindBackup(backup);
      if (!parsed.ok) throw new Error(parsed.error);
      const current = await readGithubData(cfg);
      if (
        !confirm(
          "Upload all notes and recordings to " +
            info.fullName +
            " (" +
            (info.private ? "private" : "PUBLIC") +
            ") on " +
            cfg.branch +
            "? " +
            (current.sha ? "Replace the remote file from " + current.envelope.updatedAt + "? " : "") +
            (auto ? "Enable automatic uploads for this tab?" : ""),
        )
      )
        throw new Error("Upload cancelled.");
      const saved = await writeGithubData(
        cfg,
        { ...current.envelope, backup, format: "mindmesh-github", version: 1, updatedAt: new Date().toISOString() },
        current.sha,
      );
      saveGithubConfig(userId, { ...cfg, auto, revision: saved.sha, savedAt: new Date().toLocaleString() });
    },
    onSuccess: () => {
      setStatus("Saved to GitHub at " + new Date().toLocaleString() + ".");
      toast.success("Saved to GitHub");
    },
    onError: (err: Error) => {
      setStatus(err.message);
      toast.error(err.message);
    },
  });

  const pull = useMutation({
    mutationFn: async () => {
      const cfg = config();
      const file = await readGithubData(cfg);
      if (!file.envelope.backup) throw new Error("GitHub file has no mind yet. Push this account first.");
      const parsed = parseMindBackup(file.envelope.backup);
      if (!parsed.ok) throw new Error(parsed.error);
      if (
        !confirm(
          "Replace this account with " +
            parsed.backup.memories.length +
            " memories from " +
            cfg.owner +
            "/" +
            cfg.repo +
            " (" +
            cfg.branch +
            ")? Automatic uploads will pause.",
        )
      )
        throw new Error("Restore cancelled.");
      clearGithubConfig(userId);
      setAuto(false);
      return importMind({ data: { backup: parsed.backup, expectedUser: userId } });
    },
    onSuccess: async (res) => {
      if (!res.ok) {
        toast.error(res.error);
        setStatus(res.error);
        return;
      }
      await qc.invalidateQueries();
      setStatus(`Restored ${res.summary.branchCount} branches and ${res.summary.memoryCount} memories from GitHub.`);
      toast.success("Restored from GitHub");
    },
    onError: (err: Error) => {
      setStatus(err.message);
      toast.error(err.message);
    },
  });

  const busy = test.isPending || push.isPending || pull.isPending;

  return (
    <section className="mt-4 rounded-xl border border-border bg-card p-5">
      <h2 className="font-display text-xl">GitHub storage</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        The token lasts for this tab and account and talks to GitHub directly. It is not saved on the MindMesh server. Use a
        fine-grained personal access token with Contents read and write on one repo.
      </p>
      {stored?.auto && (
        <p className="mt-2 text-sm">
          Automatic uploads go to {stored.owner}/{stored.repo} ({stored.branch}).
        </p>
      )}
      <div className="mt-4 grid gap-2">
        <Input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="GitHub owner" autoComplete="off" />
        <Input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="Repository name" autoComplete="off" />
        <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="Branch (main)" autoComplete="off" />
        <Input
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Personal access token"
          type="password"
          autoComplete="off"
        />
      </div>
      <label className="mt-3 flex gap-2 text-sm">
        <input
          type="checkbox"
          checked={auto}
          onChange={(e) => {
            setAuto(e.target.checked);
            if (!e.target.checked) clearGithubConfig(userId);
            setStatus(e.target.checked ? "Push once to enable automatic uploads." : "Automatic uploads off.");
          }}
        />
        Automatically back up changes on tab hide and sign-out after the next push
      </label>
      <p role="status" className="mt-3 text-xs text-muted-foreground">
        {status}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" variant="secondary" disabled={busy || !token} onClick={() => test.mutate()}>
          Test token
        </Button>
        <Button type="button" disabled={busy || !token} onClick={() => push.mutate()}>
          Push mind
        </Button>
        <Button type="button" variant="outline" disabled={busy || !token} onClick={() => pull.mutate()}>
          Pull mind
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            clearGithubConfig(userId);
            setAuto(false);
            setToken("");
            setStatus("Token removed from this browser.");
          }}
        >
          Forget token
        </Button>
      </div>
    </section>
  );
}
