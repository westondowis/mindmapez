import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmAction } from "@/components/confirm-action";
import { Button } from "@/components/ui/button";
import { traitRows, type SampleSource } from "@/lib/personality";
import { getPersonality, refreshPersonality, resetPersonality, setMirroringIntensity, setStyleIncludeImports } from "@/lib/server/personality";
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
