import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createHubAgent, testHubKey } from "@/lib/server/hub";

/** Each preset sets the provider adapter, a starting model and endpoint, and where to create a key. Any key works via "Other". */
const PROVIDERS = [
  { id: "openai", label: "OpenAI", provider: "openai", model: "gpt-4o", baseUrl: "", keyUrl: "https://platform.openai.com/api-keys" },
  { id: "anthropic", label: "Anthropic (Claude)", provider: "anthropic", model: "claude-sonnet-4-5", baseUrl: "", keyUrl: "https://console.anthropic.com/settings/keys" },
  { id: "google", label: "Google (Gemini)", provider: "google", model: "gemini-2.0-flash", baseUrl: "", keyUrl: "https://aistudio.google.com/apikey" },
  { id: "xai", label: "xAI (Grok)", provider: "openai_compat", model: "", baseUrl: "https://api.x.ai/v1", keyUrl: "https://console.x.ai" },
  { id: "other", label: "Other (any OpenAI-compatible key)", provider: "openai_compat", model: "", baseUrl: "", keyUrl: "" },
] as const;

const USES = [
  { id: "chat", label: "Chat (the model hub page)" },
  { id: "voice", label: "Voice (ask it by voice in the brain)" },
] as const;

export const WRITEBACK = [
  { id: "auto", label: "Save every chat to my brain" },
  { id: "summary", label: "Save summaries only" },
  { id: "review", label: "Save only when I approve" },
] as const;


export function AddModelForm({ onDone }: { onDone: (id: string) => void }) {
  const [presetId, setPresetId] = useState<(typeof PROVIDERS)[number]["id"]>("openai");
  const preset = PROVIDERS.find((x) => x.id === presetId) ?? PROVIDERS[0];
  const [name, setName] = useState("");
  const [model, setModel] = useState<string>(PROVIDERS[0].model);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState<string>(PROVIDERS[0].baseUrl);
  const [writeback, setWriteback] = useState("review");
  const [uses, setUses] = useState<string[]>(["chat"]);
  const [keyCheck, setKeyCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const testKey = useMutation({
    mutationFn: () => testHubKey({ data: { provider: preset.provider, baseUrl: baseUrl || null, apiKey } }),
    onSuccess: (r) => setKeyCheck(r.ok ? { ok: true, text: `Key works. It can use ${r.model}.` } : { ok: false, text: r.error }),
    onError: () => setKeyCheck({ ok: false, text: "Could not test the key. Try again." }),
  });
  const toggleUse = (id: string) => setUses((cur) => (cur.includes(id) ? cur.filter((u) => u !== id) : [...cur, id]));
  const create = useMutation({
    mutationFn: () =>
      createHubAgent({
        data: { displayName: name, provider: preset.provider, model, apiKey, baseUrl: baseUrl || null, writeback, capabilities: uses },
      }),
    onSuccess: (r) => (r.ok ? onDone(r.agent.id) : toast.error(r.error)),
    onError: () => toast.error("Could not connect that model."),
  });
  return (
    <form
      className="mt-4 grid gap-3 rounded-xl border border-border bg-card p-4"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <select
        aria-label="Provider"
        className="min-h-11 rounded-md border border-border bg-background px-2"
        value={presetId}
        onChange={(e) => {
          const p = PROVIDERS.find((x) => x.id === e.target.value) ?? PROVIDERS[0];
          setPresetId(p.id);
          setModel(p.model);
          setBaseUrl(p.baseUrl);
        }}
      >
        {PROVIDERS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <Input aria-label="Name" placeholder="Name (for example Claude)" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
      <Input aria-label="Model id" placeholder="Model id (optional: leave blank to use one your key allows)" value={model} onChange={(e) => setModel(e.target.value)} />
      {preset.provider === "openai_compat" && (
        <Input aria-label="Endpoint" placeholder="https://api.example.com/v1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
      )}
      <Input aria-label="API key" type="password" autoComplete="off" placeholder="Provider API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
      {preset.keyUrl && (
        <p className="text-xs text-muted-foreground">
          No key yet?{" "}
          <a className="underline" href={preset.keyUrl} target="_blank" rel="noopener noreferrer">
            Create one on the provider's site
          </a>
          , then paste it here.
        </p>
      )}
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">What can this key be used for?</legend>
        {USES.map((u) => (
          <label key={u.id} className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={uses.includes(u.id)} onChange={() => toggleUse(u.id)} />
            {u.label}
          </label>
        ))}
        {uses.length === 0 && <p className="text-xs text-destructive">Choose at least one use.</p>}
      </fieldset>
      <select aria-label="Write-back" className="min-h-11 rounded-md border border-border bg-background px-2" value={writeback} onChange={(e) => setWriteback(e.target.value)}>
        {WRITEBACK.map((w) => (
          <option key={w.id} value={w.id}>
            {w.label}
          </option>
        ))}
      </select>
      <div className="grid gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={!apiKey.trim() || testKey.isPending} onClick={() => testKey.mutate()}>
          {testKey.isPending ? "Testing..." : "Test key"}
        </Button>
        <p className="text-xs text-muted-foreground">Test key lists the models this key can use. It sends no chat message.</p>
        {keyCheck ? (
          <p role="status" className={keyCheck.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
            {keyCheck.text}
          </p>
        ) : null}
      </div>
      <Button type="submit" className="min-h-11" disabled={create.isPending}>
        {create.isPending ? "Connecting..." : "Connect"}
      </Button>
      <p className="text-xs text-muted-foreground">Anything you grant this model is sent to its provider. Your key is encrypted on the server.</p>
    </form>
  );
}
