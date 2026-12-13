export type FlushReason = "idle" | "unload" | "logout";

type Flusher = (reason: FlushReason) => Promise<void>;

const flushers = new Set<Flusher>();
const failed = new Set<Flusher>();
let dirty = false;
let inflight: Promise<void> | null = null;

export function markAccountDirty() {
  dirty = true;
}

export function registerAccountFlusher(fn: Flusher): () => void {
  flushers.add(fn);
  return () => {
    flushers.delete(fn);
    failed.delete(fn);
  };
}

export async function flushAccount(reason: FlushReason): Promise<void> {
  while (inflight) await inflight;
  const targets = dirty || reason === "logout" ? [...flushers] : [...failed];
  if (!targets.length) return;
  dirty = false;
  const run = Promise.resolve().then(async () => {
    for (const fn of targets) {
      try {
        await fn(reason);
        failed.delete(fn);
      } catch {
        if (flushers.has(fn)) failed.add(fn);
      }
    }
  });
  inflight = run;
  try {
    await run;
  } finally {
    if (inflight === run) inflight = null;
  }
}
