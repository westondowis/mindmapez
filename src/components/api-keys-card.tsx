import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getBearerToken } from "@/lib/auth/client";
import { formatRelative } from "@/lib/utils";

/** Mirrors ApiKeySummary in src/lib/agent-api/keys.ts (kept here so no server module reaches the client). */
type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};
type CreatedKey = { id: string; name: string; prefix: string; scopes: string[]; createdAt: string; key: string };

const KEYS_QUERY = ["api-keys"] as const;

/** Same-origin call to /api/settings/api-keys; the live preview's partitioned iframe needs the bearer. */
async function keysFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const bearer = getBearerToken();
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  if (init.body) headers.set("content-type", "application/json");
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const body = (await res.json().catch(() => null)) as ({ error?: { message?: string } } & T) | null;
  if (!res.ok) throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
  if (!body) throw new Error("Empty response");
  return body;
}

export function ApiKeysCard() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [allowWrite, setAllowWrite] = useState(true);
  const [revealed, setRevealed] = useState<CreatedKey | null>(null);
  const keys = useQuery({
    queryKey: KEYS_QUERY,
    queryFn: () => keysFetch<{ keys: ApiKeyRow[] }>("/api/settings/api-keys").then((r) => r.keys),
  });
  const create = useMutation({
    mutationFn: () =>
      keysFetch<CreatedKey>("/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), scopes: allowWrite ? ["brain:read", "brain:write"] : ["brain:read"] }),
      }),
    onSuccess: async (created) => {
      setRevealed(created);
      setName("");
      await qc.invalidateQueries({ queryKey: KEYS_QUERY });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not create the key"),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => keysFetch<{ key: ApiKeyRow }>(`/api/settings/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      toast.success("Key revoked");
      await qc.invalidateQueries({ queryKey: KEYS_QUERY });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not revoke the key"),
  });
  const active = (keys.data ?? []).filter((k) => !k.revokedAt);

  return (
    <section className="mt-4 rounded-xl border border-border bg-card p-5">
      <h2 className="font-display text-xl">API keys</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        Let an agent (GrokBot, ChatGPT Actions, scripts) read and add to your whole brain over the REST API. Send the key
        as <code className="rounded bg-muted px-1">Authorization: Bearer mm_live_…</code>. The spec lives at{" "}
        <code className="rounded bg-muted px-1">/api/v1/openapi.json</code>.
      </p>

      {revealed ? (
        <div className="mt-4 rounded-lg border border-highlight/60 bg-highlight/10 p-4" aria-live="polite">
          <p className="font-display text-lg">Key for {revealed.name}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Copy it now. This is the only time it's shown; MindMeld keeps just a fingerprint.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <code className="min-w-0 flex-1 select-all truncate rounded-lg border border-border bg-background px-3 py-2 text-xs" aria-label="New API key">
              {revealed.key}
            </code>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void navigator.clipboard
                  .writeText(revealed.key)
                  .then(() => toast.success("API key copied"))
                  .catch(() => toast.error("Copy failed. Select the text and copy it."));
              }}
            >
              Copy
            </Button>
          </div>
          <Button className="mt-3" variant="outline" onClick={() => setRevealed(null)}>
            I've saved it
          </Button>
        </div>
      ) : null}

      <form
        className="mt-4 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <label className="min-w-0 flex-1 text-sm">
          <span className="text-muted-foreground">Name</span>
          <Input className="mt-1" value={name} maxLength={80} placeholder="GrokBot" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
          <input type="checkbox" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} />
          Can add memories
        </label>
        <Button type="submit" variant="highlight" className="min-h-11" disabled={!name.trim() || create.isPending}>
          {create.isPending ? "Creating…" : "Create key"}
        </Button>
      </form>

      <div className="mt-4">
        {keys.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : keys.isError ? (
          <p className="text-sm text-destructive">{keys.error instanceof Error ? keys.error.message : "Could not load keys"}</p>
        ) : !active.length ? (
          <p className="text-sm text-muted-foreground">No active keys.</p>
        ) : (
          <ul className="space-y-2">
            {active.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/60 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{k.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    <code>{k.prefix}…</code> · {k.scopes.includes("brain:write") ? "read + write" : "read only"} · created{" "}
                    {formatRelative(k.createdAt)} · {k.lastUsedAt ? `used ${formatRelative(k.lastUsedAt)}` : "never used"}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={revoke.isPending}
                  onClick={() => {
                    if (window.confirm(`Revoke "${k.name}"? Agents using it stop working immediately.`)) revoke.mutate(k.id);
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
