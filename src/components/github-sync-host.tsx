import { useEffect } from "react";
import { registerAccountFlusher } from "@/lib/account-persist";
import { useCurrentUser } from "@/lib/auth/use-current-user";
import { loadGithubConfig, saveGithubConfig, writeGithubData } from "@/lib/github-store";
import { exportForSync } from "@/lib/server/backup";

export function GithubSyncHost() {
  const userId = useCurrentUser()?.id;
  useEffect(() => {
    if (!userId) return;
    let active = true;
    const report = (detail: string) => window.dispatchEvent(new CustomEvent("mindmesh-github-status", { detail }));
    const upload = async () => {
      const config = loadGithubConfig(userId);
      if (!config?.auto || !config.revision) return;
      const pending = saveGithubConfig(userId, { ...config, pending: true });
      const valid = () => active && JSON.stringify(loadGithubConfig(userId)) === JSON.stringify(pending);
      try {
        const backup = await exportForSync({ data: userId });
        if (!valid()) return;
        const saved = await writeGithubData(
          config,
          { format: "mindmesh-github", version: 1, updatedAt: new Date().toISOString(), backup },
          config.revision,
        );
        if (!valid()) return;
        const savedAt = new Date().toLocaleString();
        saveGithubConfig(userId, { ...config, pending: false, revision: saved.sha, savedAt });
        report("Last upload " + savedAt);
      } catch (error) {
        if (active) report("Upload pending. " + String(error));
        throw error;
      }
    };
    let chain = Promise.resolve();
    const enqueue = () => (chain = chain.catch(() => {}).then(upload));
    const retry = () => {
      if (loadGithubConfig(userId)?.pending) void enqueue().catch(() => {});
    };
    retry();
    window.addEventListener("online", retry);
    const unregister = registerAccountFlusher(enqueue);
    return () => {
      active = false;
      unregister();
      window.removeEventListener("online", retry);
    };
  }, [userId]);
  return null;
}
