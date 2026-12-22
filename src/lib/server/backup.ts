import { createServerFn } from "@tanstack/react-start";
import { parseMindBackup, summarizeBackup, type MindBackup } from "@/lib/backup";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql, withTransaction } from "@/lib/db";
import { newId } from "@/lib/utils";
import { exportMindCore, restoreMindCore } from "./backup-core.ts";

const RESTORE_ROLLED_BACK = "The restore failed and was rolled back. Your existing data is unchanged.";

export const exportMind = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MindBackup> => exportMindCore(await getSql(), context.userId));

export const importMind = createServerFn({ method: "POST" })
  .validator((input: { backup: unknown }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const parsed = parseMindBackup(data.backup);
    if (!parsed.ok) return { ok: false as const, error: parsed.error };
    try {
      const result = await restoreMindCore(withTransaction, context.userId, parsed.backup, newId);
      return {
        ok: true as const,
        summary: summarizeBackup(parsed.backup),
        datasetsSkipped: result.datasetsSkipped,
      };
    } catch (err) {
      console.error("[backup] restore rolled back:", err);
      return { ok: false as const, error: RESTORE_ROLLED_BACK };
    }
  });
