import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { PageHeader } from "@/components/page-header";
import { RequireAuth } from "@/components/require-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  closeHubChat,
  createHubAgent,
  deleteHubAgent,
  getHubChat,
  listHubAgents,
  listHubChats,
  sendHubMessage,
  updateHubAgent,
} from "@/lib/server/hub";
import { cn, formatRelative } from "@/lib/utils";

export const Route = createFileRoute("/hub")({ component: HubRoute });

function HubRoute() {
  return (
    <RequireAuth>
      <HubPage />
    </RequireAuth>
  );
}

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

const WRITEBACK = [
  { id: "auto", label: "Save every chat to my brain" },
  { id: "summary", label: "Save summaries only" },
  { id: "review", label: "Save only when I approve" },
] as const;

type Msg = { role: "user" | "assistant"; content: string };

function HubPage() {
  const qc = useQueryClient();
  const agents = useQuery({ queryKey: ["hub-agents"], queryFn: () => listHubAgents() });
  const [agentId, setAgentId] = useState<string | null>(null);
  const [chatId, setChatId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const list = agents.data ?? [];
  const agent = list.find((a) => a.id === agentId) ?? list[0] ?? null;

  useEffect(() => {
    if (!agentId && list[0]) setAgentId(list[0].id);
  }, [agentId, list]);

  return (
    <AppShell>
      <div className="mx-auto max-w-3xl">
        <PageHeader
          kicker="Model hub"
          title="Talk to every model in one place"
          description="Each model gets its own branch, every chat is saved as a memory in it, and each model only sees the branches you grant."
        />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {list.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                setAgentId(a.id);
                setChatId(null);
              }}
              className={cn(
                "min-h-11 rounded-full border px-4 text-sm",
                agent?.id === a.id ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground",
                !a.enabled && "opacity-50",
              )}
            >
              {a.displayName}
              <span className="ml-2 text-xs text-muted-foreground">{a.chatCount}</span>
            </button>
          ))}
          <Button variant="outline" className="min-h-11" onClick={() => setAdding((v) => !v)}>
            {adding ? "Cancel" : "Connect a model"}
          </Button>
        </div>
        {adding && (
          <AddAgent
            onDone={(id) => {
              setAdding(false);
              setAgentId(id);
              void qc.invalidateQueries({ queryKey: ["hub-agents"] });
            }}
          />
        )}
        {!agents.isLoading && !list.length && !adding && (
          <p className="mt-6 rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">
            No models connected yet. Connect one with its own API key; the key is stored encrypted on the server and never shown again.
          </p>
        )}
        {agent && (
          <>
            <AgentSettings a={agent} onRemoved={() => { setAgentId(null); setChatId(null); }} />
            <ChatArea key={agent.id} agentId={agent.id} agentName={agent.displayName} chatId={chatId} setChatId={setChatId} />
          </>
        )}
      </div>
    </AppShell>
  );
}

type AgentRow = { id: string; displayName: string; model: string; writeback: string; enabled: boolean };

function AgentSettings({ a, onRemoved }: { a: AgentRow; onRemoved: () => void }) {
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: (patch: { writeback?: string; enabled?: boolean }) => updateHubAgent({ data: { agentId: a.id, ...patch } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["hub-agents"] }),
  });
  const remove = useMutation({
    mutationFn: () => deleteHubAgent({ data: { agentId: a.id } }),
    onSuccess: () => {
      onRemoved();
      void qc.invalidateQueries({ queryKey: ["hub-agents"] });
    },
  });
  return (
    <section className="mt-4 rounded-xl border border-border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">{a.model}</span>
        <select
          aria-label="Write-back"
          className="min-h-11 rounded-md border border-border bg-background px-2"
          value={a.writeback}
          onChange={(e) => update.mutate({ writeback: e.target.value })}
        >
          {WRITEBACK.map((w) => (
            <option key={w.id} value={w.id}>
              {w.label}
            </option>
          ))}
        </select>
        <Button variant="outline" className="min-h-11" onClick={() => update.mutate({ enabled: !a.enabled })}>
          {a.enabled ? "Turn off" : "Turn on"}
        </Button>
        <Button asChild variant="outline" className="min-h-11">
          <Link to="/connectors">What can it see?</Link>
        </Button>
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => {
            if (window.confirm(`Disconnect ${a.displayName}? Its branch and chat memories stay in your brain.`)) remove.mutate();
          }}
        >
          Disconnect
        </Button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        This model starts with access to its own branch only. Grant more on the connectors page; every send is logged there.
      </p>
    </section>
  );
}

function AddAgent({ onDone }: { onDone: (id: string) => void }) {
  const [presetId, setPresetId] = useState<(typeof PROVIDERS)[number]["id"]>("openai");
  const preset = PROVIDERS.find((x) => x.id === presetId) ?? PROVIDERS[0];
  const [name, setName] = useState("");
  const [model, setModel] = useState<string>(PROVIDERS[0].model);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState<string>(PROVIDERS[0].baseUrl);
  const [writeback, setWriteback] = useState("review");
  const [uses, setUses] = useState<string[]>(["chat"]);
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
      <Button type="submit" className="min-h-11" disabled={create.isPending}>
        {create.isPending ? "Connecting..." : "Connect"}
      </Button>
      <p className="text-xs text-muted-foreground">Anything you grant this model is sent to its provider. Your key is encrypted on the server.</p>
    </form>
  );
}

function ChatArea({
  agentId,
  agentName,
  chatId,
  setChatId,
}: {
  agentId: string;
  agentName: string;
  chatId: string | null;
  setChatId: (id: string | null) => void;
}) {
  const qc = useQueryClient();
  const chats = useQuery({ queryKey: ["hub-chats", agentId], queryFn: () => listHubChats({ data: { agentId } }) });
  const open = useQuery({
    queryKey: ["hub-chat", chatId],
    queryFn: () => getHubChat({ data: { chatId: chatId! } }),
    enabled: !!chatId,
  });
  const [draft, setDraft] = useState("");
  const [local, setLocal] = useState<Msg[]>([]);
  const [sent, setSent] = useState<number | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLocal(open.data?.messages.map((m) => ({ role: m.role, content: m.content })) ?? []);
    setSent(null);
  }, [open.data, chatId]);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [local.length]);

  const send = useMutation({
    mutationFn: (text: string) => sendHubMessage({ data: { agentId, chatId, text } }),
    onSuccess: (r) => {
      if (!r.ok) return toast.error(r.error);
      setLocal((m) => [...m, { role: "assistant", content: r.reply }]);
      setSent(r.sentNodeIds.length);
      if (!chatId) setChatId(r.chatId);
      void qc.invalidateQueries({ queryKey: ["hub-chats", agentId] });
      void qc.invalidateQueries({ queryKey: ["hub-agents"] });
    },
    onError: () => toast.error("Could not reach the model."),
  });
  const close = useMutation({
    mutationFn: () => closeHubChat({ data: { chatId: chatId! } }),
    onSuccess: (r) => {
      if (!r.ok) return toast.error(r.error);
      toast.success("Saved to your brain");
      void qc.invalidateQueries({ queryKey: ["hub-chats", agentId] });
    },
  });

  return (
    <div className="mt-4 grid gap-4 md:grid-cols-[14rem_1fr]">
      <aside className="rounded-xl border border-border bg-card p-3">
        <Button className="min-h-11 w-full" variant="outline" onClick={() => setChatId(null)}>
          New chat
        </Button>
        <ul className="mt-3 max-h-72 space-y-1 overflow-y-auto text-sm">
          {(chats.data ?? []).map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => setChatId(c.id)}
                className={cn("w-full rounded-md px-2 py-2 text-left", chatId === c.id ? "bg-primary/10" : "hover:bg-muted")}
              >
                <span className="block truncate">{c.title}</span>
                <span className="text-xs text-muted-foreground">{formatRelative(c.lastMessageAt)}</span>
              </button>
            </li>
          ))}
          {!chats.data?.length && <li className="px-2 text-xs text-muted-foreground">No chats with {agentName} yet.</li>}
        </ul>
      </aside>
      <section className="flex min-h-[20rem] flex-col rounded-xl border border-border bg-card p-3">
        <div className="flex-1 space-y-3 overflow-y-auto pr-1">
          {local.map((m, i) => (
            <p
              key={i}
              className={cn(
                "max-w-[90%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm",
                m.role === "user" ? "ml-auto bg-primary/15" : "bg-muted",
              )}
            >
              {m.content}
            </p>
          ))}
          {send.isPending && <p className="text-sm text-muted-foreground">{agentName} is thinking...</p>}
          <div ref={end} />
        </div>
        {sent !== null && (
          <p className="mt-2 text-xs text-muted-foreground">
            {sent ? `${sent} saved note${sent === 1 ? "" : "s"} from your granted branches went to ${agentName}.` : `No saved notes were sent to ${agentName}.`}
          </p>
        )}
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const text = draft.trim();
            if (!text || send.isPending) return;
            setLocal((m) => [...m, { role: "user", content: text }]);
            setDraft("");
            send.mutate(text);
          }}
        >
          <Input aria-label={`Message ${agentName}`} placeholder={`Message ${agentName}`} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <Button type="submit" className="min-h-11" disabled={send.isPending}>
            Send
          </Button>
        </form>
        {chatId && (
          <Button variant="outline" className="mt-2 min-h-11 self-start" disabled={close.isPending} onClick={() => close.mutate()}>
            Summarize and save to brain
          </Button>
        )}
      </section>
    </div>
  );
}
