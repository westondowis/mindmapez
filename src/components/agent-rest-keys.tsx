import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getBearerToken } from "@/lib/auth/client";
import { formatRelative } from "@/lib/utils";

/** Mirrors ApiKeySummary in src/lib/agent-api/keys.ts (kept here so no server module reaches the client). */
export type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  connectorId: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/** Returned once, by the create call. The plaintext `key` is never returned again. */
export type CreatedRestKey = {
  id: string;
  name: string;
  prefix: string;
  connectorId: string | null;
  scopes: string[];
  createdAt: string;
  key: string;
};

export const API_KEYS_QUERY = ["api-keys"] as const;

/** Same-origin call to /api/settings/api-keys; the live preview's partitioned iframe needs the bearer. */
export async function keysFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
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

/** Creates a REST key bound to one agent. Its grants bound every answer the key gets. */
export function createRestKey(connectorId: string, name: string, allowWrite: boolean): Promise<CreatedRestKey> {
  return keysFetch<CreatedRestKey>("/api/settings/api-keys", {
    method: "POST",
    body: JSON.stringify({ name, connectorId, scopes: allowWrite ? ["brain:read", "brain:write"] : ["brain:read"] }),
  });
}

/** The REST keys of one agent, with create and revoke. Shown on the agent's card. */
export function AgentRestKeys({ connectorId, displayName, canWrite }: { connectorId: string; displayName: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [allowWrite, setAllowWrite] = useState(canWrite);
  const [revealed, setRevealed] = useState<CreatedRestKey | null>(null);
  const keys = useQuery({
    queryKey: API_KEYS_QUERY,
    queryFn: () => keysFetch<{ keys: ApiKeyRow[] }>("/api/settings/api-keys").then((r) => r.keys),
  });
  const create = useMutation({
    mutationFn: () => createRestKey(connectorId, name.trim(), allowWrite),
    onSuccess: async (created) => {
      setRevealed(created);
      setName("");
      await qc.invalidateQueries({ queryKey: API_KEYS_QUERY });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not create the REST key"),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => keysFetch(`/api/settings/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      toast.success("REST key revoked");
      await qc.invalidateQueries({ queryKey: API_KEYS_QUERY });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not revoke the REST key"),
  });
  const mine = (keys.data ?? []).filter((k) => !k.revokedAt && k.connectorId === connectorId);

  return (
    <div className="mt-3 border-t border-border pt-3">
      <p className="text-sm font-medium">REST API keys</p>
      <p className="mt-1 text-xs text-muted-foreground">
        For ChatGPT Actions, GrokBot and scripts. Send the key as <code className="rounded bg-muted px-1">Authorization: Bearer mm_live_…</code>. It
        works only inside this agent's grants.
      </p>

      {revealed ? (
        <div className="mt-3 rounded-lg border border-highlight/60 bg-highlight/10 p-3" aria-live="polite">
          <p className="text-sm font-medium">Key for {revealed.name}</p>
          <p className="mt-1 text-xs text-muted-foreground">Copy it now. It is shown only once.</p>
          <div className="mt-2 flex items-center gap-2">
            <code
              className="min-w-0 flex-1 select-all truncate rounded-lg border border-border bg-background px-3 py-2 text-xs"
              aria-label="New REST key"
            >
              {revealed.key}
            </code>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void navigator.clipboard
                  .writeText(revealed.key)
                  .then(() => toast.success("REST key copied"))
                  .catch(() => toast.error("Copy failed. Select the text and copy it."));
              }}
            >
              Copy
            </Button>
          </div>
          <Button className="mt-2" size="sm" variant="outline" onClick={() => setRevealed(null)}>
            I've saved it
          </Button>
        </div>
      ) : null}

      {keys.isError ? (
        <p className="mt-2 text-xs text-destructive">{keys.error instanceof Error ? keys.error.message : "Could not load REST keys"}</p>
      ) : mine.length ? (
        <ul className="mt-2 space-y-1.5">
          {mine.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{k.name}</span>{" "}
                <span className="text-xs text-muted-foreground">
                  <code>{k.prefix}…</code> · {k.scopes.includes("brain:write") ? "can add memories" : "read only"} ·{" "}
                  {k.lastUsedAt ? `used ${formatRelative(k.lastUsedAt)}` : "never used"}
                </span>
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={revoke.isPending}
                onClick={() => {
                  if (window.confirm(`Revoke "${k.name}"? Anything using this key stops working immediately.`)) revoke.mutate(k.id);
                }}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">No REST key yet.</p>
      )}

      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <label className="min-w-[10rem] flex-1 text-xs text-muted-foreground">
          Key name
          <Input className="mt-1" value={name} maxLength={80} placeholder={`${displayName} REST`} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} />
          Can add memories
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={!name.trim() || create.isPending}>
          {create.isPending ? "Creating…" : "New REST key"}
        </Button>
      </form>
    </div>
  );
}
