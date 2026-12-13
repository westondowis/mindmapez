import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql } from "@/lib/db";
import { isSectorId } from "@/lib/brain";
import { executeVoiceTool, voiceContext, voiceTool, pinBranch, resolveBranch } from "./voice-data";
import { negotiate, realtimeConfig } from "./voice-provider";

function realtimeKey(user: string) {
  return user === "dev-user" ? "" : process.env.OPENAI_REALTIME_API_KEY?.trim() || "";
}

export const voiceCapabilities = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(({ context }) => ({
    realtime: Boolean(realtimeKey(context.userId)),
    recorder: Boolean(process.env.LLM_API_KEY?.trim() || process.env.XAI_API_KEY?.trim()),
    tts: Boolean(process.env.LLM_API_KEY?.trim()),
  }));

const offer = z
  .object({
    sdp: z.string().startsWith("v=0").max(64000),
    choice: z.enum(["male", "female"]),
    sector: z.string().max(64).nullable(),
    continuous: z.boolean(),
    active: z.string().max(128).nullable(),
  })
  .strict();

export const startRealtime = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((input: z.infer<typeof offer>) => offer.parse(input))
  .handler(async ({ context, data }) => {
    const key = realtimeKey(context.userId);
    if (!key) return null;
    const sector = data.sector && isSectorId(data.sector) ? data.sector : null;
    const snapshot = await voiceContext(await getSql(), context.userId, sector, data.active);
    const config = realtimeConfig(
      data.choice,
      snapshot,
      process.env.OPENAI_REALTIME_MODEL?.trim() || "gpt-realtime",
      data.continuous,
    );
    return negotiate(data.sdp, config, key);
  });

export const runVoiceTool = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((input: z.infer<typeof voiceTool>) => voiceTool.parse(input))
  .handler(async ({ context, data }) => {
    if (!realtimeKey(context.userId)) throw new Error("Realtime unavailable");
    return executeVoiceTool(await getSql(), context.userId, data);
  });

export const voicePin = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((input: { id: string; pinned?: boolean }) =>
    z.object({ id: z.string().min(1).max(128), pinned: z.boolean().optional() }).parse(input),
  )
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    if (data.pinned !== undefined) {
      const rows = await pinBranch(sql, context.userId, data.id, data.pinned);
      return rows.length ? data.pinned : null;
    }
    return (
      (await resolveBranch(sql, context.userId, data.id)).find((b) => b.id === data.id)
        ?.voice_pinned ?? null
    );
  });
