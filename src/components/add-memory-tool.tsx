import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ClipboardCopy, ClipboardPaste } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { defaultSectors } from "@/lib/brain";
import { buildExtractorPrompt } from "@/lib/external-memory";
import { getGraph } from "@/lib/server/memories";
import { smartSortAndQueueExternalMemory } from "@/lib/server/reviews";

/** Copy text with a textarea fallback (iOS PWAs can reject navigator.clipboard). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** Add Memory: copy an extractor prompt for any AI, paste its output, smart-sort it into the Review queue. */
export function AddMemoryTool({ embedded = false }: { embedded?: boolean } = {}) {
  const qc = useQueryClient();
  const graph = useQuery({ queryKey: ["graph"], queryFn: () => getGraph(), staleTime: 60_000 });
  const sectors = graph.data?.sectors?.length ? graph.data.sectors : defaultSectors();
  const prompt = useMemo(() => buildExtractorPrompt(sectors), [sectors]);
  const [copied, setCopied] = useState(false);
  const [text, setText] = useState("");
  const [done, setDone] = useState<number | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);

  const send = useMutation({
    mutationFn: () => smartSortAndQueueExternalMemory({ data: { pastedText: text } }),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      setDone(res.count);
      setText("");
      void qc.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: () => toast.error("Could not queue that. Try again."),
  });

  async function onCopy() {
    const ok = await copyText(prompt);
    if (!ok) {
      toast.error("Couldn't copy. Select the prompt text and copy it manually.");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  async function onPaste() {
    try {
      const t = await navigator.clipboard.readText();
      if (t) {
        setText(t);
        setDone(null);
      }
    } catch {
      toast.message("Paste isn't allowed here. Long-press the box and choose Paste.");
      area.current?.focus();
    }
  }

  return (
    <section className={embedded ? "" : "rounded-xl border border-primary/40 bg-card p-5"} data-testid="add-memory-tool">
      {embedded ? null : <h2 className="font-display text-xl">Add Memory</h2>}
      <p className="mt-1 text-sm text-muted-foreground">Copy this prompt, paste it at the end of any ChatGPT, Claude, Gemini, or Grok chat, and paste the output below.</p>

      <p className="mt-4 text-[11px] font-medium uppercase tracking-[0.16em] text-primary">Step 1 · Copy the prompt</p>
      <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background p-3 text-[11px] leading-relaxed text-muted-foreground">{prompt}</pre>
      <Button type="button" className="mt-2 w-full sm:w-auto" onClick={() => void onCopy()} data-testid="add-memory-copy">
        {copied ? <Check className="size-4" /> : <ClipboardCopy className="size-4" />}
        {copied ? "Copied!" : "Copy Prompt"}
      </Button>

      <p className="mt-5 text-[11px] font-medium uppercase tracking-[0.16em] text-primary">Step 2 · Paste and smart-sort</p>
      <Textarea
        ref={area}
        className="mt-2 min-h-32"
        rows={6}
        value={text}
        placeholder="Paste the AI output (or any raw notes) here…"
        onChange={(e) => {
          setText(e.target.value);
          setDone(null);
        }}
        data-testid="add-memory-input"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => void onPaste()}>
          <ClipboardPaste className="size-4" />
          Paste from Clipboard
        </Button>
        <Button type="button" disabled={!text.trim() || send.isPending} onClick={() => send.mutate()} data-testid="add-memory-submit">
          {send.isPending ? "Sorting…" : "Smart Sort & Send to Approvals"}
        </Button>
      </div>

      {done != null ? (
        <div className="mt-3 rounded-xl border border-primary/40 bg-primary/10 p-3 text-sm" role="status">
          <p>
            Smart-sorted {done} {done === 1 ? "memory" : "memories"} into your Review Queue.
          </p>
          <Link to="/review" className="mt-1 inline-block min-h-11 py-2 font-medium text-primary">
            Open Review Queue →
          </Link>
        </div>
      ) : null}
    </section>
  );
}
