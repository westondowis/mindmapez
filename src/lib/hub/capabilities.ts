/**
 * What a connected model may be used for. Chosen when the key is added and enforced on every send:
 * "chat" lets the model answer in the hub chat page, "voice" lets the voice panel route to it.
 * Pure functions only, so the rules are testable without a database.
 */
export const HUB_CAPABILITIES = ["chat", "voice"] as const;
export type HubCapability = (typeof HUB_CAPABILITIES)[number];

/** Capabilities a model gets when none are chosen. */
export const DEFAULT_CAPABILITIES: readonly HubCapability[] = ["chat"];

export function isHubCapability(v: unknown): v is HubCapability {
  return typeof v === "string" && (HUB_CAPABILITIES as readonly string[]).includes(v);
}

/**
 * Cleans a list from the client: keeps known capabilities once each, in a stable order.
 * Returns null when the input is not a list or ends up empty, so the caller can refuse it.
 * @param input Untrusted value from the request body.
 */
export function normalizeCapabilities(input: unknown): HubCapability[] | null {
  if (input === undefined || input === null) return [...DEFAULT_CAPABILITIES];
  if (!Array.isArray(input)) return null;
  const picked = new Set(input.filter(isHubCapability));
  const out = HUB_CAPABILITIES.filter((c) => picked.has(c));
  return out.length ? out : null;
}

/** True when the model was granted the channel. Unknown or empty grants allow nothing. */
export function allowsChannel(granted: readonly string[] | null | undefined, channel: HubCapability): boolean {
  return Array.isArray(granted) && granted.includes(channel);
}
