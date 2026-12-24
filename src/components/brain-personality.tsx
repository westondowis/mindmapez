import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import { Button } from "@/components/ui/button";
import { traitRows, type SampleSource } from "@/lib/personality";
import { getPersonality, refreshPersonality, resetPersonality, setMirroringIntensity, setStyleIncludeImports } from "@/lib/server/personality";
import { listRefineKeys, refineVoiceWithLlm, revertVoiceToRules } from "@/lib/server/personality-refine";
import { cn } from "@/lib/utils";

const LEVELS = [
  { id: "off", label: "Off" },
  { id: "subtle", label: "Subtle" },
  { id: "natural", label: "Natural" },
] as const;

const SOURCE_NAME: Record<SampleSource, string> = { voice: "voice", chat: "chat", note: "note", import: "imported" };

/** Settings: how the brain mirrors your voice. Structure and rules, never a chip list of phrases. */
export function BrainPersonalityCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["personality"], queryFn: () => getPersonality() });
  const refresh = () => qc.invalidateQueries({ queryKey: ["personality"] });
  const keysQ = useQuery({ queryKey: ["personality", "refine-keys"], queryFn: () => listRefineKeys() });
  const [pickedKey, setPickedKey] = useState("");
  const refine = useMutation({
    mutationFn: (helperKeyId: string) => refineVoiceWithLlm({ data: { helperKeyId } }),
    onSuccess: (r) => {
      if (r.ok) toast.success(`Voice refined with ${r.displayName}.`);
      else toast.message(r.error);
      void refresh();
    },
    onError: () => toast.error("Refining failed. Your voice is unchanged."),
  });
  const revert = useMutation({
    mutationFn: () => revertVoiceToRules(),
    onSuccess: () => {
      toast.success("Back to the rule-based voice.");
      void refresh();
    },
  });
  const level = useMutation({ mutationFn: (l: string) => setMirroringIntensity({ data: { level: l } }), onSuccess: refresh });
  const imports = useMutation({
    mutationFn: (include: boolean) => setStyleIncludeImports({ data: { include } }),
    onSuccess: (r) => {
      toast[r.refreshed ? "success" : "message"](r.refreshed ? "Voice updated." : "Not enough of your own words to learn from yet.");
      void refresh();
    },
  });
  const redo = useMutation({
    mutationFn: () => refreshPersonality(),
    onSuccess: (r) => {
      toast[r.ok ? "success" : "message"](r.ok ? "Voice refreshed from your recent words." : "Not enough recent voice or chat to learn from yet.");
      void refresh();
    },
  });
  const wipe = useMutation({
    mutationFn: () => resetPersonality(),
    onSuccess: () => {
      toast.success("Voice reset.");
      void refresh();
    },
  });
  const p = q.data;
  const profile = p?.profile ?? null;
  const refinement = p?.refinement;
  const sources = profile
    ? (Object.keys(profile.sourceCounts) as SampleSource[])
        .filter((s) => profile.sourceCounts[s] > 0)
        .map((s) => `${profile.sourceCounts[s]} ${SOURCE_NAME[s]}`)
        .join(", ")
    : "";

  return (
    <section className="rounded-xl border border-border bg-card p-5" data-testid="brain-personality">
      <h3 className="font-display text-lg">Voice mirroring</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        The brain answers in a voice close to yours. It learns how you build sentences from what you say and type.
      </p>

      {refinement?.drift.show && profile ? (
        <div role="status" data-testid="refine-banner" className="mt-4 rounded-lg border border-border bg-secondary/60 p-3 text-sm">
          <p className="flex items-start gap-2 text-foreground">
            <Sparkles aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
            <span>
              {refinement.drift.reason === "drift"
                ? `Voice intake has grown by ${refinement.drift.chars.toLocaleString()} characters across ${refinement.drift.items} new ${refinement.drift.items === 1 ? "item" : "items"} since your last LLM sync. Rule-based traits may miss nuance. Refine with a connected LLM.`
                : `Your voice has only been learned by rules so far, from ${profile.sampleCount} samples. Refine with a connected LLM to catch nuance the rules miss.`}
            </span>
          </p>
        </div>
      ) : null}

      <div role="radiogroup" aria-label="Mirroring level" className="mt-4 grid grid-cols-3 gap-1 rounded-lg border border-border p-1">
        {LEVELS.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={p?.level === l.id}
            onClick={() => level.mutate(l.id)}
            className={cn(
              "min-h-11 rounded-md text-sm transition-colors",
              p?.level === l.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
            )}
          >
            {l.label}
          </button>
        ))}
      </div>

      {profile ? (
        <div className="mt-4 space-y-4">
          <p className="text-sm text-foreground" data-testid="voice-summary">
            {profile.summary}
          </p>
          <dl className="grid gap-2 text-sm">
            {traitRows(profile.traits, profile.avoid).map((row) => (
              <div key={row.label} className="grid grid-cols-[6.5rem_1fr] gap-2">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="text-foreground">{row.value}</dd>
              </div>
            ))}
          </dl>

          {profile.quotes.length ? (
            <div>
              <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">In your words</p>
              <ul className="mt-2 space-y-2">
                {profile.quotes.map((quote, i) => (
                  <li key={i} className="rounded-lg border border-border bg-background px-3 py-2 text-sm">
                    “{quote.text}”
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <details className="rounded-lg border border-border p-3">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm text-muted-foreground">
              Raw samples ({profile.rawSamples.length})
            </summary>
            <p className="mt-1 text-xs text-muted-foreground">Learned from {profile.sampleCount} samples: {sources}.</p>
            <ul className="mt-2 space-y-2">
              {profile.rawSamples.map((s, i) => (
                <li key={i} className="whitespace-pre-wrap rounded-md bg-background p-2 text-xs text-muted-foreground">
                  <span className="uppercase tracking-wide">{SOURCE_NAME[s.source]}</span>: {s.text}
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">Nothing learned yet. Talk to the brain a few times, then tap Refresh now.</p>
      )}

      {profile ? (
        <RefineSection
          keys={keysQ.data ?? []}
          keysLoading={keysQ.isPending}
          picked={pickedKey}
          onPick={setPickedKey}
          mode={refinement?.mode ?? "rules"}
          lastRefinedAt={refinement?.lastRefinedAt ?? null}
          lastRefinedProvider={refinement?.lastRefinedProvider ?? null}
          lastRefinedModel={refinement?.lastRefinedModel ?? null}
          refining={refine.isPending}
          reverting={revert.isPending}
          onRefine={(id) => refine.mutate(id)}
          onRevert={() => revert.mutate()}
        />
      ) : null}

      <button
        type="button"
        role="switch"
        aria-checked={!!p?.includeImports}
        disabled={imports.isPending}
        onClick={() => imports.mutate(!p?.includeImports)}
        className="mt-5 flex min-h-11 w-full items-center justify-between gap-4 border-t border-border pt-4 text-left"
      >
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">Learn from imported files</span>
          <span className="block text-xs text-muted-foreground">
            Off by default. Reference files and pasted AI output stay out of the voice unless you turn this on.
          </span>
        </span>
        <span aria-hidden className={cn("relative h-6 w-11 shrink-0 rounded-full transition-colors", p?.includeImports ? "bg-primary" : "bg-secondary")}>
          <span className={cn("absolute top-0.5 size-5 rounded-full bg-background transition-transform", p?.includeImports ? "translate-x-5" : "translate-x-0.5")} />
        </span>
      </button>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={redo.isPending} onClick={() => redo.mutate()}>
          {redo.isPending ? "Learning…" : "Refresh now"}
        </Button>
        <ConfirmAction
          label="Reset voice"
          title="Reset how the brain learned your voice?"
          description="Clears the summary, the rules and the samples. Your notes and chats are kept, and the brain learns again as you talk."
          confirmLabel="Reset voice"
          pending={wipe.isPending}
          onConfirm={() => wipe.mutate()}
        />
      </div>
    </section>
  );
}

type HelperKey = { id: string; displayName: string; provider: string; model: string };

type RefineSectionProps = {
  keys: HelperKey[];
  keysLoading: boolean;
  picked: string;
  onPick: (id: string) => void;
  mode: "rules" | "llm_refined";
  lastRefinedAt: string | null;
  lastRefinedProvider: string | null;
  lastRefinedModel: string | null;
  refining: boolean;
  reverting: boolean;
  onRefine: (id: string) => void;
  onRevert: () => void;
};

/** Explicit, user-started LLM refinement. Nothing here runs in the background. */
function RefineSection({
  keys,
  keysLoading,
  picked,
  onPick,
  mode,
  lastRefinedAt,
  lastRefinedProvider,
  lastRefinedModel,
  refining,
  reverting,
  onRefine,
  onRevert,
}: RefineSectionProps) {
  const selected = keys.some((k) => k.id === picked) ? picked : (keys[0]?.id ?? "");
  const hasKeys = keys.length > 0;
  const when = lastRefinedAt ? new Date(lastRefinedAt).toLocaleDateString() : null;
  return (
    <div className="mt-5 space-y-3 border-t border-border pt-4" data-testid="refine-section">
      <div>
        <p className="text-sm font-medium text-foreground">Refine with an LLM</p>
        <p className="text-xs text-muted-foreground">
          Sends your measured traits and up to eight short excerpts of your own words to the key you pick, and uses that provider&apos;s tokens. It runs only when you tap the button.
        </p>
      </div>
      <label htmlFor="refine-key" className="block text-xs text-muted-foreground">
        Helper key
      </label>
      <select
        id="refine-key"
        value={selected}
        disabled={!hasKeys || refining}
        onChange={(e) => onPick(e.target.value)}
        className="min-h-11 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-60"
      >
        {hasKeys ? (
          keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.displayName} · {k.model}
            </option>
          ))
        ) : (
          <option value="">No connected LLM</option>
        )}
      </select>
      {!hasKeys && !keysLoading ? (
        <p className="text-sm text-muted-foreground">
          No connected LLM yet.{" "}
          <Link to="/connectors" className="text-foreground underline underline-offset-4">
            Add a helper key in Helpers and connectors
          </Link>
          , then come back to refine.
        </p>
      ) : null}
      {mode === "llm_refined" && when ? (
        <p className="text-xs text-muted-foreground">
          Refined with {lastRefinedProvider ?? "an LLM"}
          {lastRefinedModel ? ` (${lastRefinedModel})` : ""} on {when}.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!selected || refining || reverting} onClick={() => onRefine(selected)}>
          {refining ? "Refining…" : "Refine with LLM"}
        </Button>
        {mode === "llm_refined" ? (
          <Button type="button" variant="outline" disabled={refining || reverting} onClick={onRevert}>
            {reverting ? "Reverting…" : "Revert to rules"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
