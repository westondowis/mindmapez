import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { PageHeader } from "@/components/page-header";
import { RequireAuth } from "@/components/require-auth";
import { AgentRestKeys, API_KEYS_QUERY, createRestKey, type CreatedRestKey } from "@/components/agent-rest-keys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ConnectorSummary } from "@/lib/connectors/admin";
import { AddModelForm } from "@/components/models/add-model";
import { grantedCapabilities, isFullAccess, isWholeBrainGrant, type AccessGrant } from "@/lib/connectors/access";
import type { CapabilityCheck, CheckStatus } from "@/lib/connectors/test-connection";
import {
  normalizeFlags,
  PERMISSION_LABELS,
  PERMISSIONS,
  type AuditStatus,
  type Permission,
  type PermissionFlags,
  type ScopeKind,
} from "@/lib/connectors/types";
import {
  createConnector,
  listConnectorAudit,
  listConnectors,
  previewConnectorScope,
  revokeConnector,
  saveConnectorGrants,
  setConnectorGoogleEmail,
  testConnector,
  type ConnectorTreeNode,
} from "@/lib/server/connectors";
import { getAppOauthStatus } from "@/lib/server/app-oauth";
import { decidePendingAction, listPendingActions } from "@/lib/server/actions";
import { listHubAgents } from "@/lib/server/hub";
import { cn, formatRelative } from "@/lib/utils";
import { EmojiGlyph } from "@/components/emoji-glyph";

export const Route = createFileRoute("/connectors")({ component: ConnectorsRoute });

function ConnectorsRoute() {
  return (
    <RequireAuth>
      <ConnectorsPage />
    </RequireAuth>
  );
}

type Sector = { id: string; label: string; emoji: string };
type DraftGrant = {
  key: string;
  scopeKind: ScopeKind;
  scopeRef: string | null;
  permissions: PermissionFlags;
  allowedApps: string;
  allowedDomains: string;
};
const splitList = (v: string) => v.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const toGrantInput = ({ scopeKind, scopeRef, permissions, allowedApps, allowedDomains }: DraftGrant) => ({
  scopeKind,
  scopeRef,
  permissions,
  allowedApps: splitList(allowedApps),
  allowedDomains: splitList(allowedDomains),
});

const NO_FLAGS: PermissionFlags = { read: false, search: false, write_review: false, write_direct: false, execute: false };
let draftSeq = 0;
const draftKey = () => `g${(draftSeq += 1)}`;

function newDraft(): DraftGrant {
  return {
    key: draftKey(),
    scopeKind: "branch",
    scopeRef: null,
    permissions: { ...NO_FLAGS, read: true, search: true },
    allowedApps: "",
    allowedDomains: "",
  };
}

/** The "All branches" grant: one root grant, covering everything in the brain, including branches added later. */
function allBranchesDraft(): DraftGrant {
  return { ...newDraft(), scopeKind: "root", scopeRef: null };
}

/** "Frontal lobe › Work-Life › Real-Estate" for a branch id. */
function branchTrail(id: string, byId: Map<string, ConnectorTreeNode>, sectors: Sector[]) {
  const names: string[] = [];
  const seen = new Set<string>();
  let node = byId.get(id);
  let top = node;
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    names.unshift(node.name);
    top = node;
    node = node.parentId ? byId.get(node.parentId) : undefined;
  }
  const sector = sectors.find((s) => s.id === top?.sectorId);
  return [sector?.label ?? "Unsorted", ...names].join(" › ");
}

function scopeLabel(g: { scopeKind: ScopeKind; scopeRef: string | null }, byId: Map<string, ConnectorTreeNode>, sectors: Sector[]) {
  if (g.scopeKind === "root") return "All branches";
  if (g.scopeKind === "sector") return sectors.find((s) => s.id === g.scopeRef)?.label ?? "Main branch";
  if (!g.scopeRef) return "Pick a branch";
  return byId.has(g.scopeRef) ? branchTrail(g.scopeRef, byId, sectors) : "Deleted branch";
}

/** Whether an agent can write at all, through a direct or a review grant. */
const hasWriteGrant = (grants: { permissions: PermissionFlags }[]) =>
  grants.some((g) => g.permissions.write_direct || g.permissions.write_review);

type PresetId = "mcp" | "grok" | "gemini";

/** What the owner gets back after an agent is made: the MCP token, and a REST key when one was asked for. */
type Reveal = { name: string; token: string; presetId: PresetId; restKey: CreatedRestKey | null };

const STATUS_WORDS: Record<CheckStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  not_granted: "Not granted",
  untested: "Untested",
};

/** Setup steps for each agent type. Shown before the first token is made and again after it. */
const PRESETS: { id: PresetId; label: string; summary: string; steps: string[] }[] = [
  {
    id: "mcp",
    label: "Any MCP client",
    summary: "Claude Desktop, Cursor and other apps that add a remote MCP server.",
    steps: [
      "In the app, open its remote MCP server settings (sometimes called Connectors or MCP servers).",
      "Add a server with the MCP URL shown above.",
      "Add the header Authorization: Bearer followed by the token. You see the token once, right after you create the agent.",
      "Ask the app to list its tools. You should see the tools for the branches you granted.",
    ],
  },
  {
    id: "grok",
    label: "Grok",
    summary: "Grok's custom connector, on your Grok account, with a bearer header.",
    steps: [
      "In Grok, add a custom connector. Grok's docs say custom connectors use Streamable HTTP by default and accept static bearer tokens or custom HTTP headers.",
      "Set the URL to the MCP URL shown above.",
      "Add a custom HTTP header named Authorization, with the value Bearer followed by the agent token. You see the token once, right after you create the agent.",
      "Save it, then come back here and press Test connection on the agent. Grok's menu labels may differ; the Authorization header is what matters.",
    ],
  },
  {
    id: "gemini",
    label: "Gemini Enterprise",
    summary: "Google-address binding. Gemini Enterprise's own OAuth sign-in is not built yet.",
    steps: [
      "Enter the Google address that Gemini Enterprise signs in with.",
      "Add the MCP URL shown above to Gemini Enterprise as a custom MCP server.",
      "Gemini sends a Google access token. MindMeld accepts it only when its address matches the one bound here, and only for this agent. This is address binding, not OAuth: the OAuth sign-in (Phase 5) is not built yet.",
    ],
  },
];

function SectionTitle({ title, hint, action }: { title: string; hint: string; action?: ReactNode }) {
  return (
    <div className="mt-8 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="font-display text-2xl">{title}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{hint}</p>
      </div>
      {action}
    </div>
  );
}

/** Says, before saving, what a whole-brain grant can do. Full access also needs a confirm tick (in the wizard). */
function AccessWarning({ grants }: { grants: AccessGrant[] }) {
  const whole = grants.filter(isWholeBrainGrant);
  if (!whole.length) return null;
  const caps = [...new Set(whole.flatMap((g) => grantedCapabilities(g)))].join(", ");
  if (isFullAccess(grants)) {
    return (
      <div role="alert" className="mt-4 rounded-lg border border-destructive/60 bg-destructive/10 p-4 text-sm">
        <p className="font-medium">This agent gets access to everything in your brain.</p>
        <p className="mt-1 text-muted-foreground">
          Based on the permissions you chose ({caps}), it can read everything, change it, and run actions. Only continue if you trust this agent.
        </p>
      </div>
    );
  }
  return (
    <div className="mt-4 rounded-lg border border-highlight/60 bg-highlight/10 p-4 text-sm">
      <p className="font-medium">This agent can see every branch.</p>
      <p className="mt-1 text-muted-foreground">It has: {caps}. New branches are covered automatically.</p>
    </div>
  );
}

function AgentWizard({
  tree,
  sectors,
  byId,
  onCancel,
  onCreated,
}: {
  tree: ConnectorTreeNode[];
  sectors: Sector[];
  byId: Map<string, ConnectorTreeNode>;
  onCancel: () => void;
  onCreated: (reveal: Reveal) => void;
}) {
  const [presetId, setPresetId] = useState<PresetId>("mcp");
  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
  const [name, setName] = useState("");
  const [allBranches, setAllBranches] = useState(false);
  const [grants, setGrants] = useState<DraftGrant[]>([newDraft()]);
  const [googleEmail, setGoogleEmail] = useState("");
  const [withRestKey, setWithRestKey] = useState(true);
  const [understood, setUnderstood] = useState(false);
  const access: AccessGrant[] = grants.map((g) => ({ scopeKind: g.scopeKind, permissions: g.permissions }));
  const full = isFullAccess(access);
  const writes = hasWriteGrant(grants);
  const needsGoogle = presetId === "gemini";
  const create = useMutation({
    mutationFn: async () => {
      const res = await createConnector({ data: { displayName: name, grants: grants.map(toGrantInput) } });
      if (!res.ok) throw new Error(res.error);
      return res;
    },
    onSuccess: async (res) => {
      // The token is shown whatever happens here, so a failed Google or REST key save never hides it.
      if (needsGoogle && googleEmail.trim()) {
        const bound = await setConnectorGoogleEmail({ data: { connectorId: res.connectorId, googleEmail: googleEmail.trim() } });
        if (!bound.ok) toast.error(`The agent was created, but its Google address was not saved (${bound.error}). Set it on the agent card.`);
      }
      let restKey: CreatedRestKey | null = null;
      if (withRestKey) {
        try {
          restKey = await createRestKey(res.connectorId, `${name.trim()} REST`, writes);
        } catch (e) {
          toast.error(`The agent was created, but its REST key was not (${e instanceof Error ? e.message : "unknown error"}). Make one on the agent card.`);
        }
      }
      onCreated({ name: name.trim(), token: res.token, presetId, restKey });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not create the agent"),
  });
  const blocked =
    create.isPending ||
    !name.trim() ||
    grants.some((g) => g.scopeKind !== "root" && !g.scopeRef) ||
    (needsGoogle && !googleEmail.trim()) ||
    (full && !understood);

  return (
    <section className="mt-4 rounded-xl border border-border bg-card p-5">
      <h3 className="font-display text-xl">New agent</h3>
      <fieldset className="mt-3">
        <legend className="text-sm text-muted-foreground">Which agent is it?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              aria-pressed={p.id === presetId}
              onClick={() => {
                setPresetId(p.id);
                setUnderstood(false);
              }}
              className={cn("min-h-11 rounded-lg border p-3 text-left", p.id === presetId ? "border-primary bg-primary/10" : "border-border")}
            >
              <span className="block text-sm font-medium">{p.label}</span>
              <span className="mt-1 block text-xs text-muted-foreground">{p.summary}</span>
            </button>
          ))}
        </div>
      </fieldset>
      <div className="mt-4 rounded-lg border border-border bg-background/60 p-4">
        <p className="text-sm font-medium">First time? Follow these steps.</p>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
          {preset.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>
      <label className="mt-4 block text-sm">
        <span className="text-muted-foreground">Name</span>
        <Input className="mt-1" value={name} maxLength={60} placeholder={needsGoogle ? "Gemini Enterprise" : "Claude Desktop"} onChange={(e) => setName(e.target.value)} />
      </label>
      {needsGoogle ? (
        <label className="mt-3 block text-sm">
          <span className="text-muted-foreground">Google address Gemini Enterprise signs in with</span>
          <Input className="mt-1" type="email" autoComplete="off" placeholder="you@example.com" value={googleEmail} onChange={(e) => setGoogleEmail(e.target.value)} />
        </label>
      ) : null}

      <label className="mt-4 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-primary"
          checked={allBranches}
          onChange={(e) => {
            const on = e.target.checked;
            setAllBranches(on);
            setGrants(on ? [allBranchesDraft()] : [newDraft()]);
            setUnderstood(false);
          }}
        />
        <span>
          <span className="font-medium">All branches</span>
          <span className="block text-xs text-muted-foreground">
            Covers everything in your brain, including branches you add later. Leave it off to pick specific branches.
          </span>
        </span>
      </label>

      {allBranches ? (
        <div className="mt-3 rounded-lg border border-border bg-background/60 p-3">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">What it can do across all branches</p>
          <PermissionToggles
            value={grants[0]?.permissions ?? NO_FLAGS}
            onChange={(permissions) => {
              setGrants((prev) => prev.map((g) => ({ ...g, permissions })));
              setUnderstood(false);
            }}
          />
          <ScopePreview scopeKind="root" scopeRef={null} />
        </div>
      ) : (
        <div className="mt-4">
          <ScopeListEditor
            value={grants}
            onChange={(next) => {
              setGrants(next);
              setUnderstood(false);
            }}
            tree={tree}
            sectors={sectors}
            byId={byId}
            allowRoot={false}
          />
        </div>
      )}
      <AccessWarning grants={access} />
      {full ? (
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
          I understand this agent can access everything above.
        </label>
      ) : null}

      <label className="mt-4 flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 size-4 accent-primary" checked={withRestKey} onChange={(e) => setWithRestKey(e.target.checked)} />
        <span>
          Also make a REST API key for this agent
          <span className="block text-xs text-muted-foreground">
            For ChatGPT Actions, GrokBot and scripts. It is bound to this agent, so it sees only what this agent's grants allow.
          </span>
        </span>
      </label>

      <div className="mt-4 flex gap-2">
        <Button variant="highlight" disabled={blocked} onClick={() => create.mutate()}>
          {create.isPending ? "Creating…" : "Create and show keys"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

function ConnectorsPage() {
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ["connectors"], queryFn: () => listConnectors() });
  const models = useQuery({ queryKey: ["hub-agents"], queryFn: () => listHubAgents() });
  const tree = data.data?.tree ?? [];
  const sectors = data.data?.sectors ?? [];
  const byId = useMemo(() => new Map(tree.map((n) => [n.id, n])), [tree]);
  const all = data.data?.connectors ?? [];
  const agents = all.filter((c) => c.kind === "mcp_static");
  const modelList = models.data ?? [];
  const [adding, setAdding] = useState(false);
  const [connectingModel, setConnectingModel] = useState(false);
  const [revealed, setRevealed] = useState<Reveal | null>(null);
  // Resolved after hydration so the server and client render the same first frame.
  const [mcpUrl, setMcpUrl] = useState("/mcp");
  useEffect(() => setMcpUrl(`${window.location.origin}/mcp`), []);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["connectors"] });
    void qc.invalidateQueries({ queryKey: ["connector-audit"] });
    void qc.invalidateQueries({ queryKey: API_KEYS_QUERY });
  };

  return (
    <AppShell>
      <div className="mx-auto max-w-2xl">
        <PageHeader
          kicker="Helpers"
          title="Helpers and connectors"
          description="Connect the agents, models and apps you use. Each agent sees only what you grant it, and every action it takes is logged below."
        />

        <PendingApprovals />

        <SectionTitle
          title="Agents"
          hint="MCP clients, Grok and Gemini Enterprise. Each agent is one connector: its own MCP token, its own REST keys, and its own scope."
          action={
            !adding ? (
              <Button variant="highlight" onClick={() => setAdding(true)}>
                Add an agent
              </Button>
            ) : null
          }
        />

        <section className="mt-4 rounded-xl border border-border bg-card p-5">
          <h3 className="font-display text-lg">MCP endpoint</h3>
          <p className="mt-2 text-sm text-muted-foreground">
            Point an MCP client at this URL and send the agent's token as <code className="rounded bg-muted px-1">Authorization: Bearer mm_…</code>.
          </p>
          <CopyRow value={mcpUrl} label="MCP URL" />
        </section>

        {revealed ? (
          <section className="mt-4 rounded-xl border border-highlight/60 bg-card p-5" aria-live="polite">
            <h3 className="font-display text-lg">Keys for {revealed.name}</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              Copy them now. They are shown only once; MindMeld keeps just a fingerprint of each. If you lose one, revoke it and make a new one.
            </p>
            <p className="mt-4 text-sm font-medium">MCP token</p>
            <CopyRow value={revealed.token} label="Agent token" secret />
            {revealed.restKey ? (
              <>
                <p className="mt-4 text-sm font-medium">REST API key</p>
                <CopyRow value={revealed.restKey.key} label="REST API key" secret />
              </>
            ) : null}
            <p className="mt-4 text-sm font-medium">Next steps</p>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              {(PRESETS.find((p) => p.id === revealed.presetId)?.steps ?? []).map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <Button className="mt-3" variant="outline" onClick={() => setRevealed(null)}>
              I've saved them
            </Button>
          </section>
        ) : null}

        {adding ? (
          <AgentWizard
            tree={tree}
            sectors={sectors}
            byId={byId}
            onCancel={() => setAdding(false)}
            onCreated={(reveal) => {
              setAdding(false);
              setRevealed(reveal);
              refresh();
            }}
          />
        ) : null}

        <div className="mt-4 space-y-3">
          {data.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : !agents.length ? (
            <p className="rounded-xl border border-border bg-card/70 p-5 text-sm text-muted-foreground">
              No agents yet. Add one, follow its steps, then press Test connection.
            </p>
          ) : (
            agents.map((c) => <ConnectorCard key={c.id} connector={c} tree={tree} sectors={sectors} byId={byId} onChanged={refresh} />)
          )}
        </div>

        <SectionTitle
          title="Models"
          hint="Chat with models using your own key. Keys are encrypted on the server and never shown again."
          action={
            <Button variant="outline" onClick={() => setConnectingModel((v) => !v)}>
              {connectingModel ? "Cancel" : "Connect a model"}
            </Button>
          }
        />
        {connectingModel ? (
          <div className="mt-4">
            <AddModelForm
              onDone={() => {
                setConnectingModel(false);
                void qc.invalidateQueries({ queryKey: ["hub-agents"] });
              }}
            />
          </div>
        ) : null}
        {modelList.length ? (
          <ul className="mt-3 space-y-2">
            {modelList.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-4 text-sm">
                <span>
                  <span className="font-medium">{m.displayName}</span> <span className="text-muted-foreground">{m.model}</span>
                </span>
                <Link className="underline" to="/hub">
                  Open chat
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 rounded-xl border border-border bg-card/70 p-5 text-sm text-muted-foreground">No models connected yet.</p>
        )}

        <SectionTitle title="Apps" hint="Sign in to the apps you use. Each sign-in needs its OAuth app registered on this server first." />
        <AppSignIns />

        <AuditLog connectors={all} />
      </div>
    </AppShell>
  );
}

const APP_SIGN_INS = [
  { id: "google", label: "Google", apps: "Gmail, Google Drive and Calendar", envVar: "GOOGLE_CLIENT_ID" },
  { id: "microsoft", label: "Microsoft", apps: "Outlook and OneDrive", envVar: "MICROSOFT_CLIENT_ID" },
] as const;

/** One card per app sign-in. Each says whether its OAuth client is configured; none can connect yet. */
function AppSignIns() {
  const status = useQuery({ queryKey: ["app-oauth-status"], queryFn: () => getAppOauthStatus() });
  return (
    <ul className="mt-3 grid gap-3 sm:grid-cols-2">
      {APP_SIGN_INS.map((app) => {
        const configured = app.id === "google" ? status.data?.google : status.data?.microsoft;
        return (
          <li key={app.id} className="rounded-xl border border-border bg-card p-4">
            <p className="font-medium">{app.label}</p>
            <p className="mt-1 text-sm text-muted-foreground">{app.apps}</p>
            <p className="mt-3 text-xs text-muted-foreground">
              {status.isError
                ? "Couldn't check the server setup."
                : !status.data
                  ? "Checking…"
                  : configured
                    ? "OAuth app configured. Sign-in is not built yet."
                    : (
                        <>
                          OAuth credentials required (<code className="rounded bg-muted px-1">{app.envVar}</code>)
                        </>
                      )}
            </p>
            <Button className="mt-3" size="sm" variant="outline" disabled>
              Connect
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function CopyRow({ value, label, secret = false }: { value: string; label: string; secret?: boolean }) {
  return (
    <div className="mt-3 flex items-center gap-2">
      <code
        className={cn(
          "min-w-0 flex-1 truncate rounded-lg border border-border bg-background px-3 py-2 text-xs",
          secret && "select-all",
        )}
        aria-label={label}
      >
        {value}
      </code>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          void navigator.clipboard
            .writeText(value)
            .then(() => toast.success(`${label} copied`))
            .catch(() => toast.error("Copy failed. Select the text and copy it."));
        }}
      >
        Copy
      </Button>
    </div>
  );
}

function ConnectorCard({
  connector,
  tree,
  sectors,
  byId,
  onChanged,
}: {
  connector: ConnectorSummary;
  tree: ConnectorTreeNode[];
  sectors: Sector[];
  byId: Map<string, ConnectorTreeNode>;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<DraftGrant[] | null>(null);
  const active = connector.status === "active";
  const save = useMutation({
    mutationFn: async (grants: DraftGrant[]) => {
      const res = await saveConnectorGrants({
        data: {
          connectorId: connector.id,
          grants: grants.map(toGrantInput),
        },
      });
      if (!res.ok) throw new Error(res.error);
    },
    onSuccess: () => {
      toast.success("Scope saved. It applies to the agent's next request.");
      setEditing(null);
      onChanged();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the scope"),
  });
  const revoke = useMutation({
    mutationFn: async () => {
      const res = await revokeConnector({ data: { connectorId: connector.id } });
      if (!res.ok) throw new Error(res.error);
    },
    onSuccess: () => {
      toast.success(`${connector.displayName} revoked. Its MCP token and REST keys stop working.`);
      onChanged();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not revoke"),
  });
  const [googleDraft, setGoogleDraft] = useState(connector.googleEmail ?? "");
  const saveGoogle = useMutation({
    mutationFn: async (googleEmail: string | null) => {
      const res = await setConnectorGoogleEmail({ data: { connectorId: connector.id, googleEmail } });
      if (!res.ok) throw new Error(res.error);
      return res.googleEmail;
    },
    onSuccess: (saved) => {
      toast.success(saved ? "Google account saved." : "Google account removed.");
      setGoogleDraft(saved ?? "");
      onChanged();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the Google account"),
  });

  const [checks, setChecks] = useState<CapabilityCheck[] | null>(null);
  const testIt = useMutation({
    mutationFn: async () => {
      const res = await testConnector({ data: { connectorId: connector.id } });
      if (!res.ok) throw new Error(res.error);
      return res.checks;
    },
    onSuccess: (list) => setChecks(list),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not test the connection"),
  });

  return (
    <article className={cn("rounded-xl border border-border bg-card p-4", !active && "opacity-70")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 font-medium">
            {connector.displayName}
            <Badge tone={active ? "success" : "muted"}>{active ? "Active" : "Revoked"}</Badge>
            {isFullAccess(connector.grants) ? <Badge tone="problem">Full access</Badge> : null}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            <code>{connector.tokenPrefix ?? "mm_"}…</code> · created {formatRelative(connector.createdAt)}
            {connector.lastUsedAt ? ` · last used ${formatRelative(connector.lastUsedAt)}` : " · never used"}
            {connector.revokedAt ? ` · revoked ${formatRelative(connector.revokedAt)}` : ""}
          </p>
        </div>
        {active && !editing ? (
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setEditing(
                  connector.grants.map((g) => ({
                    key: draftKey(),
                    scopeKind: g.scopeKind,
                    scopeRef: g.scopeRef,
                    permissions: g.permissions,
                    allowedApps: g.allowedApps.join(", "),
                    allowedDomains: g.allowedDomains.join(", "),
                  })),
                )
              }
            >
              Edit scope
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={revoke.isPending}
              onClick={() => {
                if (window.confirm(`Revoke ${connector.displayName}? Its MCP token and REST keys stop working on the next request.`)) {
                  revoke.mutate();
                }
              }}
            >
              Revoke
            </Button>
          </div>
        ) : null}
      </div>

      {active ? (
        <div className="mt-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={testIt.isPending} onClick={() => testIt.mutate()}>
              {testIt.isPending ? "Testing…" : "Test connection"}
            </Button>
            <span className="text-xs text-muted-foreground">
              Runs each granted capability as this agent. Test writes are rolled back, so nothing is kept.
            </span>
          </div>
          {checks ? (
            <ul className="mt-2 space-y-1 text-sm">
              {checks.map((c) => (
                <li key={c.id} className="flex flex-wrap gap-x-2">
                  <span className="font-medium">{c.label}:</span>
                  <span className={c.status === "failed" ? "text-destructive" : "text-muted-foreground"}>{STATUS_WORDS[c.status]}</span>
                  <span className="text-muted-foreground">{c.detail}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {active ? (
        <AgentRestKeys connectorId={connector.id} displayName={connector.displayName} canWrite={hasWriteGrant(connector.grants)} />
      ) : null}

      {active ? (
        <form
          className="mt-3 flex flex-wrap items-end gap-2 border-t border-border pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            const next = googleDraft.trim();
            if (next && next !== (connector.googleEmail ?? "")) saveGoogle.mutate(next);
          }}
        >
          <div className="min-w-[14rem] flex-1">
            <label htmlFor={`google-${connector.id}`} className="text-xs font-medium text-muted-foreground">
              Gemini Enterprise Google account (address binding)
            </label>
            <Input
              id={`google-${connector.id}`}
              type="email"
              autoComplete="off"
              placeholder="you@gmail.com"
              value={googleDraft}
              onChange={(e) => setGoogleDraft(e.target.value)}
              className="mt-1"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={saveGoogle.isPending || !googleDraft.trim() || googleDraft.trim() === (connector.googleEmail ?? "")}
          >
            Save account
          </Button>
          {connector.googleEmail ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saveGoogle.isPending}
              onClick={() => saveGoogle.mutate(null)}
            >
              Remove
            </Button>
          ) : null}
          <p className="w-full text-xs text-muted-foreground">
            Only this Google account can reach this agent through Gemini Enterprise. This is address binding, not Gemini Enterprise OAuth (Phase 5,
            not built yet). Each account can be bound to one active agent.
          </p>
        </form>
      ) : null}

      {editing ? (
        <>
          <ScopeListEditor value={editing} onChange={setEditing} tree={tree} sectors={sectors} byId={byId} allowRoot />
          <div className="mt-3 flex gap-2">
            <Button
              size="sm"
              variant="highlight"
              disabled={save.isPending || !editing.length || editing.some((g) => g.scopeKind !== "root" && !g.scopeRef)}
              onClick={() => save.mutate(editing)}
            >
              Save scope
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </>
      ) : active ? (
        <ul className="mt-3 space-y-1.5">
          {connector.grants.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-1.5 text-sm">
              <span className="font-medium">{scopeLabel(g, byId, sectors)}</span>
              {PERMISSIONS.filter((p) => g.permissions[p]).map((p) => (
                <Badge key={p} tone={p === "write_direct" ? "problem" : "default"}>
                  {PERMISSION_LABELS[p].label}
                </Badge>
              ))}
            </li>
          ))}
          {!connector.grants.length ? <li className="text-sm text-muted-foreground">No scope: it can't see anything.</li> : null}
        </ul>
      ) : null}
    </article>
  );
}

function ScopeListEditor({
  value,
  onChange,
  tree,
  sectors,
  byId,
  allowRoot = true,
}: {
  value: DraftGrant[];
  onChange: (next: DraftGrant[]) => void;
  tree: ConnectorTreeNode[];
  sectors: Sector[];
  byId: Map<string, ConnectorTreeNode>;
  /** False in the wizard, where "All branches" is its own toggle. */
  allowRoot?: boolean;
}) {
  const update = (key: string, patch: Partial<DraftGrant>) =>
    onChange(value.map((g) => (g.key === key ? { ...g, ...patch } : g)));
  return (
    <div className="mt-4 space-y-3">
      {value.map((g, i) => (
        <div key={g.key} className="rounded-lg border border-border bg-background/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Scope {i + 1}</p>
            {value.length > 1 ? (
              <Button size="sm" variant="ghost" onClick={() => onChange(value.filter((x) => x.key !== g.key))}>
                Remove
              </Button>
            ) : null}
          </div>
          <ScopePicker
            value={g}
            tree={tree}
            sectors={sectors}
            byId={byId}
            allowRoot={allowRoot}
            onPick={(scopeKind, scopeRef) => update(g.key, { scopeKind, scopeRef })}
          />
          <PermissionToggles value={g.permissions} onChange={(permissions) => update(g.key, { permissions })} />
          {g.permissions.execute ? (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="text-xs text-muted-foreground">
                Apps it may act in (app slugs, e.g. gmail, slack)
                <Input
                  className="mt-1"
                  value={g.allowedApps}
                  placeholder="gmail"
                  onChange={(e) => update(g.key, { allowedApps: e.target.value })}
                />
              </label>
              <label className="text-xs text-muted-foreground">
                Websites for the browser bridge (e.g. facebook.com)
                <Input
                  className="mt-1"
                  value={g.allowedDomains}
                  placeholder="facebook.com"
                  onChange={(e) => update(g.key, { allowedDomains: e.target.value })}
                />
              </label>
              <p className="text-xs text-muted-foreground sm:col-span-2">Every action waits for your approval.</p>
            </div>
          ) : null}
          <ScopePreview scopeKind={g.scopeKind} scopeRef={g.scopeRef} />
        </div>
      ))}
      <Button size="sm" variant="outline" onClick={() => onChange([...value, newDraft()])}>
        Add another scope
      </Button>
    </div>
  );
}

function ScopePicker({
  value,
  tree,
  sectors,
  byId,
  allowRoot,
  onPick,
}: {
  value: { scopeKind: ScopeKind; scopeRef: string | null };
  tree: ConnectorTreeNode[];
  sectors: Sector[];
  byId: Map<string, ConnectorTreeNode>;
  allowRoot: boolean;
  onPick: (kind: ScopeKind, ref: string | null) => void;
}) {
  const [open, setOpen] = useState(value.scopeKind !== "root" && !value.scopeRef);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const children = useMemo(() => {
    const map = new Map<string, ConnectorTreeNode[]>();
    for (const n of tree) {
      const parentKey = n.parentId && byId.has(n.parentId) ? n.parentId : `sector:${n.sectorId ?? "unsorted"}`;
      const list = map.get(parentKey) ?? [];
      list.push(n);
      map.set(parentKey, list);
    }
    return map;
  }, [tree, byId]);
  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const pick = (kind: ScopeKind, ref: string | null) => {
    onPick(kind, ref);
    setOpen(false);
    setFilter("");
  };
  const isPicked = (kind: ScopeKind, ref: string | null) => value.scopeKind === kind && value.scopeRef === ref;
  const row = (kind: ScopeKind, ref: string | null) =>
    cn(
      "flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-primary/10",
      isPicked(kind, ref) && "bg-primary/15 text-primary",
    );

  const renderBranches = (parentKey: string, depth: number): React.ReactNode =>
    (children.get(parentKey) ?? []).map((n) => {
      const kids = children.get(n.id)?.length ?? 0;
      const isOpen = expanded.has(n.id);
      return (
        <li key={n.id}>
          <div className="flex items-center" style={{ paddingLeft: depth * 14 }}>
            <button
              type="button"
              className="size-6 shrink-0 text-xs text-muted-foreground"
              aria-label={isOpen ? `Collapse ${n.name}` : `Expand ${n.name}`}
              disabled={!kids}
              onClick={() => toggle(n.id)}
            >
              {kids ? (isOpen ? "▾" : "▸") : ""}
            </button>
            <button type="button" className={row("branch", n.id)} onClick={() => pick("branch", n.id)}>
              {n.emoji ? <><EmojiGlyph value={n.emoji} />{" "}</> : null}
              {n.name}
            </button>
          </div>
          {kids && isOpen ? <ul>{renderBranches(n.id, depth + 1)}</ul> : null}
        </li>
      );
    });

  const q = filter.trim().toLowerCase();
  const matches = q ? tree.filter((n) => n.name.toLowerCase().includes(q)).slice(0, 40) : [];

  return (
    <div className="mt-2">
      <button
        type="button"
        className="flex w-full items-center justify-between rounded-lg border border-border bg-background px-3 py-2 text-left text-sm"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={cn(value.scopeKind !== "root" && !value.scopeRef && "text-muted-foreground")}>
          {scopeLabel(value, byId, sectors)}
        </span>
        <span className="text-xs text-muted-foreground">{open ? "Close" : "Change"}</span>
      </button>
      {open ? (
        <div className="mt-2 rounded-lg border border-border bg-card p-2">
          <Input value={filter} placeholder="Find a branch" onChange={(e) => setFilter(e.target.value)} aria-label="Find a branch" />
          {q ? (
            <ul className="mt-2 max-h-72 overflow-y-auto">
              {matches.map((n) => (
                <li key={n.id}>
                  <button type="button" className={cn(row("branch", n.id), "block w-full")} onClick={() => pick("branch", n.id)}>
                    {branchTrail(n.id, byId, sectors)}
                  </button>
                </li>
              ))}
              {!matches.length ? <li className="px-2 py-1.5 text-sm text-muted-foreground">No branch matches.</li> : null}
            </ul>
          ) : (
            <ul className="mt-2 max-h-80 overflow-y-auto">
              {allowRoot ? (
                <li className="flex items-center">
                  <span className="size-6 shrink-0" />
                  <button type="button" className={row("root", null)} onClick={() => pick("root", null)}>
                    🧠 All branches <span className="text-xs text-muted-foreground">(everything)</span>
                  </button>
                </li>
              ) : null}
              {sectors.map((s) => {
                const key = `sector:${s.id}`;
                const kids = children.get(key)?.length ?? 0;
                const isOpen = expanded.has(key);
                return (
                  <li key={s.id}>
                    <div className="flex items-center">
                      <button
                        type="button"
                        className="size-6 shrink-0 text-xs text-muted-foreground"
                        aria-label={isOpen ? `Collapse ${s.label}` : `Expand ${s.label}`}
                        disabled={!kids}
                        onClick={() => toggle(key)}
                      >
                        {kids ? (isOpen ? "▾" : "▸") : ""}
                      </button>
                      <button type="button" className={row("sector", s.id)} onClick={() => pick("sector", s.id)}>
                        <EmojiGlyph value={s.emoji} /> {s.label}
                      </button>
                    </div>
                    {kids && isOpen ? <ul>{renderBranches(key, 1)}</ul> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function PermissionToggles({ value, onChange }: { value: PermissionFlags; onChange: (next: PermissionFlags) => void }) {
  const set = (p: Permission, on: boolean) => {
    const next = { ...value, [p]: on };
    // Search and act need read; turning read off turns them off too.
    if (p === "read" && !on) {
      next.search = false;
      next.execute = false;
    }
    onChange(normalizeFlags(next));
  };
  return (
    <fieldset className="mt-3">
      <legend className="sr-only">Permissions</legend>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {PERMISSIONS.map((p) => (
          <label key={p} className="flex items-start gap-2 rounded-md px-1 py-1 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              checked={value[p]}
              onChange={(e) => set(p, e.target.checked)}
            />
            <span>
              <span className="font-medium">{PERMISSION_LABELS[p].label}</span>
              <span className="block text-xs text-muted-foreground">{PERMISSION_LABELS[p].hint}</span>
            </span>
          </label>
        ))}
      </div>
      {value.write_direct ? (
        <p className="mt-2 text-xs text-problem">Write skips your review queue. Only allow it for agents you fully trust.</p>
      ) : null}
    </fieldset>
  );
}

function ScopePreview({ scopeKind, scopeRef }: { scopeKind: ScopeKind; scopeRef: string | null }) {
  const enabled = scopeKind === "root" || Boolean(scopeRef);
  const preview = useQuery({
    queryKey: ["scope-preview", scopeKind, scopeRef],
    queryFn: () => previewConnectorScope({ data: { scopeKind, scopeRef } }),
    enabled,
  });
  if (!enabled) return null;
  const d = preview.data;
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {!d
        ? "Counting what this exposes…"
        : d.ok
          ? `Exposes ${d.branches} branch${d.branches === 1 ? "" : "es"} and ${d.memories} memor${d.memories === 1 ? "y" : "ies"}, plus anything added under it later.`
          : d.error}
    </p>
  );
}

const STATUS_TONE: Record<AuditStatus, "success" | "muted" | "problem" | "gold"> = {
  allowed: "success",
  denied: "muted",
  boundary_violation: "problem",
  error: "problem",
  pending_approval: "gold",
};

const STATUS_LABEL: Record<AuditStatus, string> = {
  allowed: "Allowed",
  denied: "Denied",
  boundary_violation: "Blocked: outside scope",
  error: "Error",
  pending_approval: "Waiting for review",
};

const PENDING_QUERY = ["pending-actions"];

/**
 * Actions agents proposed that wait for the owner. Nothing runs until approved.
 * Renders nothing when the queue is empty, so there is no placeholder to maintain.
 * App actions have no integration on this server yet, so they can only be rejected.
 */
function PendingApprovals() {
  const qc = useQueryClient();
  const actions = useQuery({
    queryKey: PENDING_QUERY,
    queryFn: () => listPendingActions(),
    refetchInterval: 15_000,
  });
  const decide = useMutation({
    mutationFn: (v: { id: string; approve: boolean }) => decidePendingAction({ data: v }),
    onSuccess: (res, v) => {
      if (res.ok) toast.success(v.approve ? "Approved." : "Rejected.");
      else toast.error(res.error || "That action could not be updated.");
      void qc.invalidateQueries({ queryKey: PENDING_QUERY });
      void qc.invalidateQueries({ queryKey: ["connector-audit"] });
    },
    onError: () => toast.error("Could not reach the server."),
  });
  const pending = (actions.data ?? []).filter((a) => a.status === "pending");
  if (!pending.length) return null;
  return (
    <section className="mt-4 rounded-xl border border-highlight/60 bg-card p-5" aria-live="polite">
      <h2 className="font-display text-xl">Waiting for your approval</h2>
      <p className="mt-1 text-sm text-muted-foreground">An agent asked to do these. Nothing runs until you approve it.</p>
      <ul className="mt-3 divide-y divide-border">
        {pending.map((a) => {
          const busy = decide.isPending && decide.variables?.id === a.id;
          const canApprove = a.kind === "browser";
          return (
            <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-sm">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{a.summary || a.action || "Proposed action"}</p>
                <p className="text-xs text-muted-foreground">
                  {a.connectorName ?? "Agent"} · {formatRelative(a.createdAt)}
                  {canApprove ? null : " · No app integration on this server yet"}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => decide.mutate({ id: a.id, approve: false })}>
                  Reject
                </Button>
                {canApprove ? (
                  <Button size="sm" variant="highlight" disabled={busy} onClick={() => decide.mutate({ id: a.id, approve: true })}>
                    Approve
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AuditLog({ connectors }: { connectors: ConnectorSummary[] }) {
  const [connectorId, setConnectorId] = useState<string>("");
  const [status, setStatus] = useState<AuditStatus | "">("");
  const audit = useQuery({
    queryKey: ["connector-audit", connectorId, status],
    queryFn: () => listConnectorAudit({ data: { connectorId: connectorId || null, status: status || null } }),
  });
  const select = "rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm";
  const entries = audit.data?.entries ?? [];
  return (
    <section className="mt-6 rounded-xl border border-border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-xl">Activity</h2>
        {audit.data ? (
          <Badge tone={audit.data.chain.ok ? "success" : "problem"}>
            {audit.data.chain.ok ? `Log intact · ${audit.data.chain.rows} entries` : "Log tampering detected"}
          </Badge>
        ) : null}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Every agent request, newest first. The log can't be edited or deleted, and each entry is chained to the one before it.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <select className={select} value={connectorId} onChange={(e) => setConnectorId(e.target.value)} aria-label="Connector">
          <option value="">All connectors</option>
          {connectors.map((c) => (
            <option key={c.id} value={c.id}>
              {c.displayName}
            </option>
          ))}
        </select>
        <select className={select} value={status} onChange={(e) => setStatus(e.target.value as AuditStatus | "")} aria-label="Result">
          <option value="">All results</option>
          {(Object.keys(STATUS_LABEL) as AuditStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
      {audit.isLoading ? (
        <p className="mt-3 text-sm text-muted-foreground">Loading…</p>
      ) : !entries.length ? (
        <p className="mt-3 text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {entries.map((e) => (
            <li key={e.seq} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className="w-24 shrink-0 text-xs text-muted-foreground" title={e.createdAt}>
                {formatRelative(e.createdAt)}
              </span>
              <span className="font-medium">{e.connectorName ?? "Connector"}</span>
              <span className="text-muted-foreground">{e.toolName ?? e.action.replace("_", " ")}</span>
              {e.targetBranchId ? (
                <span className="truncate text-muted-foreground">→ {e.targetBranchName ?? "unknown branch"}</span>
              ) : null}
              <Badge className="ml-auto" tone={STATUS_TONE[e.status]}>
                {STATUS_LABEL[e.status]}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
