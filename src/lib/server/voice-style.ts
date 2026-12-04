import { getSql } from "@/lib/db";
import { shouldDistillStyle } from "@/lib/voice";
import { distillUserPersonality } from "./personality";

type Sql = Awaited<ReturnType<typeof getSql>>;

/** Add one voice turn to the account counter and return the new total (0 if the account has no settings row). */
export async function bumpVoiceTurn(sql: Sql, userId: string): Promise<number> {
  const rows = await sql<{ voice_turn_count: number }>`
    update user_settings set voice_turn_count = voice_turn_count + 1
    where user_id = ${userId}
    returning voice_turn_count
  `;
  return Number(rows[0]?.voice_turn_count ?? 0);
}

/** Kept for existing callers: the profile is now learned by distillUserPersonality (source-weighted). Never throws. */
export async function distillStyleProfile(userId: string): Promise<void> {
  await distillUserPersonality(userId);
}

/** Count a turn and, every few turns, refresh the profile in the background without delaying the reply. */
export async function noteVoiceTurn(sql: Sql, userId: string): Promise<void> {
  const count = await bumpVoiceTurn(sql, userId);
  if (shouldDistillStyle(count)) void distillStyleProfile(userId);
}
