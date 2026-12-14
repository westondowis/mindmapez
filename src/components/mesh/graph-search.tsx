import { ExplainButton } from "@/components/explain-sheet";
import * as Dialog from "@radix-ui/react-dialog";
import { Search, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { buildSearchIndex, filterSearchIndex, type SearchScope, type SearchTarget } from "@/lib/graph-search";
import { searchMemories } from "@/lib/server/search";
import type { GraphPayload } from "@/lib/types";

const TIER_LABEL = { 1: "Tag", 2: "Branch", 3: "Title / summary", 4: "Full text" } as const;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function GraphSearchPanel({ graph, onPick }: { graph: GraphPayload; onPick: (target: SearchTarget) => void }) {
  const uid = useId();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [tags, setTags] = useState<string[]>([]);
  const index = useMemo(() => buildSearchIndex(graph), [graph]);
  const availableTags = useMemo(() => [...new Set(index.flatMap(entry => entry.tags))].sort(), [index]);
  const results = useMemo(() => filterSearchIndex(index, { query, scope, tags }), [index, query, scope, tags]);
  // Tier 0 is the instant local filter above; tiers 1–3 (and opt-in deep search) run on the server.
  const serverQuery = useDebounced(query.trim(), 300);
  const [deepFor, setDeepFor] = useState<string | null>(null);
  const deep = deepFor === serverQuery && serverQuery.length > 1;
  const tiered = useQuery({
    queryKey: ["tier-search", serverQuery, deep],
    queryFn: () => searchMemories({ data: { query: serverQuery, deep } }),
    enabled: serverQuery.length > 1 && scope !== "branches" && !tags.length,
    staleTime: 30_000,
  });
  const localIds = useMemo(() => new Set(results.map(r => r.id)), [results]);
  const memoryById = useMemo(() => new Map(graph.memories.map(m => [m.id, m])), [graph.memories]);
  const extra = (tiered.data?.hits ?? []).filter(h => !localIds.has(h.id) && memoryById.has(h.id));
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <label htmlFor={`${uid}-query`} className="text-sm text-muted-foreground">Keywords in titles, descriptions or key points</label>
      <Input id={`${uid}-query`} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search every branch and memory…" />
      <div role="group" aria-label="Search scope" className="flex flex-wrap gap-2">
        {([['all', 'All'], ['branches', 'Branches'], ['memories', 'Memories']] as const).map(([value, label]) => (
          <Button key={value} type="button" size="sm" variant={scope === value ? "default" : "outline"} aria-pressed={scope === value} onClick={() => setScope(value)}>{label}</Button>
        ))}
      </div>
      {availableTags.length ? <fieldset className="max-h-28 overflow-y-auto rounded-xl border border-border p-2">
        <legend className="px-1 text-xs text-muted-foreground">Tags · match all selected (branches use their own memories’ tags)</legend>
        <div className="flex flex-wrap gap-2">
          {availableTags.map(tag => <label key={tag} className="flex items-center gap-1.5 rounded-md bg-secondary px-2 py-1 text-xs">
            <input type="checkbox" checked={tags.includes(tag)} onChange={() => setTags(current => current.includes(tag) ? current.filter(t => t !== tag) : [...current, tag])} />{tag}
          </label>)}
        </div>
      </fieldset> : null}
      <p role="status" className="text-xs text-muted-foreground">{results.length} results across all depths</p>
      <ul className="max-h-[45dvh] space-y-2 overflow-y-auto overscroll-contain pb-1" aria-label="Graph search results">
        {results.map(result => <li key={`${result.type}-${result.id}`}>
          <button type="button" disabled={!result.branchId || !result.sectorId} onClick={() => onPick({ type: result.type, id: result.id })}
            className="w-full rounded-xl border border-border bg-card p-3 text-left hover:border-primary focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
            <span className="text-[10px] uppercase tracking-wide text-primary">{result.type} · {result.branchId ? graph.concepts.find(c => c.id === result.branchId)?.name : "No owning branch link"}</span>
            <p className="text-sm font-medium">{result.title}</p>
            <p className="line-clamp-2 text-xs text-muted-foreground">{result.snippet}</p>
            {result.tags.length ? <p className="mt-1 text-[10px] text-muted-foreground">{result.tags.map(tag => `#${tag}`).join(" ")}</p> : null}
          </button>
          <ExplainButton targetType={result.type} targetId={result.id} title={result.title} className="mt-0.5" />
        </li>)}
      </ul>
      {extra.length ? <section aria-label="Deeper matches" className="space-y-2">
        <p className="text-xs uppercase tracking-wide text-muted-foreground">Also matching tags, branches and summaries</p>
        <ul className="max-h-[35dvh] space-y-2 overflow-y-auto overscroll-contain">
          {extra.map(hit => { const m = memoryById.get(hit.id)!; return <li key={`tier-${hit.id}`}>
            <button type="button" onClick={() => onPick({ type: "memory", id: hit.id })} className="w-full rounded-xl border border-border bg-card p-3 text-left hover:border-primary focus-visible:outline-2 focus-visible:outline-primary">
              <span className="text-[10px] uppercase tracking-wide text-primary">{TIER_LABEL[hit.tier]} · {hit.via}</span>
              <p className="text-sm font-medium">{m.title}</p>
              <p className="line-clamp-2 text-xs text-muted-foreground">{m.snippet}</p>
            </button>
            <ExplainButton targetType="memory" targetId={hit.id} title={m.title} className="mt-0.5" />
          </li>; })}
        </ul>
      </section> : null}
      {serverQuery.length > 1 && scope !== "branches" && !tags.length ? <div className="flex flex-wrap items-center gap-2">
        {tiered.isFetching ? <span role="status" className="text-xs text-muted-foreground">Searching tags and summaries…</span> : null}
        {!deep ? <Button type="button" size="sm" variant="outline" onClick={() => setDeepFor(serverQuery)}>Deep search full text &amp; datasets</Button> : <span className="text-xs text-muted-foreground">Deep search included full text and dataset rows.</span>}
      </div> : null}
      {!results.length && !extra.length && !tiered.isFetching ? <p className="text-sm text-muted-foreground">No matches. Try fewer keywords or tags.</p> : null}
    </div>
  );
}

export function GraphSearchDialog({ graph, onPick }: { graph: GraphPayload; onPick: (target: SearchTarget) => void }) {
  const [open, setOpen] = useState(false);
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger asChild><Button type="button" size="sm" variant="outline" className="pointer-events-auto min-h-10 shrink-0 gap-1 px-2 sm:px-3"><Search className="size-4" />Search</Button></Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm" />
      <Dialog.Content className="fixed left-1/2 top-[var(--visible-center)] z-50 max-h-[var(--dialog-height)] w-[min(94vw,44rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-background p-4 shadow-soft sm:p-6">
        <div className="mb-2 flex items-center justify-between gap-2">
          <Dialog.Title className="font-display text-xl">Search your whole graph</Dialog.Title>
          <Dialog.Close asChild><Button type="button" size="icon" variant="ghost" aria-label="Close graph search"><X className="size-4" /></Button></Dialog.Close>
        </div>
        <Dialog.Description className="mb-4 text-sm text-muted-foreground">Jump to any branch, or center and highlight a memory on its owning branch.</Dialog.Description>
        <GraphSearchPanel graph={graph} onPick={target => { onPick(target); setOpen(false); }} />
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
