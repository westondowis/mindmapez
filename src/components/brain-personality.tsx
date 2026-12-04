import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { getPersonality, refreshPersonality, removeSignaturePhrase, resetPersonality, setMirroringIntensity } from "@/lib/server/personality";

const LEVELS = [
  { id: "off", label: "Off" },
  { id: "subtle", label: "Subtle" },
  { id: "natural", label: "Natural" },
] as const;

/** More tab: see what the brain has learned about how you talk, dial mirroring, refresh or reset it. */
export function BrainPersonalityCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["personality"], queryFn: () => getPersonality() });
  const refresh = () => qc.invalidateQueries({ queryKey: ["personality"] });
  const level = useMutation({ mutationFn: (l: string) => setMirroringIntensity({ data: { level: l } }), onSuccess: refresh });
  const drop = useMutation({ mutationFn: (phrase: string) => removeSignaturePhrase({ data: { phrase } }), onSuccess: refresh });
  const redo = useMutation({
    mutationFn: () => refreshPersonality(),
    onSuccess: (r) => {
      toast[r.ok ? "success" : "message"](r.ok ? "Style refreshed from your recent talking." : "Not enough recent voice or chat to learn from yet.");
      void refresh();
    },
  });
  const wipe = useMutation({
    mutationFn: () => resetPersonality(),
    onSuccess: () => {
      toast.success("Personality reset.");
      void refresh();
    },
  });
  const p = q.data;

  return (
    <section className="mt-4 rounded-xl border border-border bg-card p-5" data-testid="brain-personality">
      <h2 className="font-display text-xl">Brain Personality &amp; Voice Mirroring</h2>
      <p className="mt-1 text-sm text-muted-foreground">The brain picks up how you talk and answers in a similar voice, naturally. Imported files never count.</p>

      <div className="mt-3 flex gap-1 rounded-lg border border-border p-1" role="radiogroup" aria-label="Mirroring level">
        {LEVELS.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={p?.level === l.id}
            onClick={() => level.mutate(l.id)}
            className={cn("min-h-11 flex-1 rounded-md text-sm transition-colors", p?.level === l.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary")}
          >
            {l.label}
          </button>
        ))}
      </div>

      {p?.profile ? (
        <p className="mt-3 text-sm text-muted-foreground">{p.profile}</p>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">Nothing learned yet. Talk to the brain a few times, then tap Refresh.</p>
      )}

      {p?.phrases.length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {p.phrases.map((ph) => (
            <span key={ph.phrase} className="inline-flex min-h-9 items-center gap-1 rounded-full border border-border bg-background px-3 text-sm" title={ph.context}>
              {ph.phrase}
              <button type="button" aria-label={`Stop mirroring ${ph.phrase}`} className="flex size-7 items-center justify-center text-muted-foreground hover:text-foreground" onClick={() => drop.mutate(ph.phrase)}>
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {p?.excerpts.length ? (
        <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
          {p.excerpts.map((e, i) => (
            <li key={i}>“{e.text}”</li>
          ))}
        </ul>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={redo.isPending} onClick={() => redo.mutate()}>
          {redo.isPending ? "Learning…" : "Refresh now"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={wipe.isPending}
          onClick={() => {
            if (window.confirm("Wipe everything the brain learned about how you talk?")) wipe.mutate();
          }}
        >
          Reset personality
        </Button>
      </div>
    </section>
  );
}
