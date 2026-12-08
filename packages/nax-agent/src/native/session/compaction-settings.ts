/**
 * The compaction settings schema, shared by nax (`execution.compaction`) and the
 * facade's native backend (`NativeBackendOptions.compaction`). One definition,
 * so the two surfaces cannot drift on ranges, defaults or messages.
 *
 * Percentages of the model's window rather than absolute token counts:
 * nax-ai's catalog spans 4095 to 3.5M tokens, and an absolute reserve is
 * negative on the smallest windows -- compaction would fire every round trip
 * and shrink nothing. An absolute TRIGGER is still useful on the largest of
 * those windows, so `compactAtTokens` is an optional cap on the trigger; 0
 * turns it off.
 */
import { z } from "zod";
import type { ResolvedCompaction } from "./compaction.ts";

/** Below this a cap is indistinguishable from a mis-set percentage. */
export const MIN_COMPACT_AT_TOKENS = 10_000;

export const DEFAULT_COMPACTION: ResolvedCompaction = { enabled: true, compactAtPercent: 90, keepRecentPercent: 30 };

export const COMPACTION_KEEP_GAP_MESSAGE = "keepRecentPercent must be at least 20 points below compactAtPercent";

const enabledField = z.boolean();
const compactAtPercentField = z.number().int().min(50).max(99);
const keepRecentPercentField = z.number().int().min(5).max(79);
const compactAtTokensField = z
  .number()
  .int()
  .refine((tokens) => tokens === 0 || tokens >= MIN_COMPACT_AT_TOKENS, {
    message: `compactAtTokens must be 0 (off) or at least ${MIN_COMPACT_AT_TOKENS}`,
  });

export const compactionSettingsSchema = z
  .object({
    enabled: enabledField.default(DEFAULT_COMPACTION.enabled),
    compactAtPercent: compactAtPercentField.default(DEFAULT_COMPACTION.compactAtPercent),
    keepRecentPercent: keepRecentPercentField.default(DEFAULT_COMPACTION.keepRecentPercent),
    compactAtTokens: compactAtTokensField.optional(),
  })
  .refine((c) => compactionKeepGapError(c) === undefined, { message: COMPACTION_KEEP_GAP_MESSAGE })
  .default({ ...DEFAULT_COMPACTION });

/** The same four validators, every field optional, no defaults and no cross-field rule. */
export const compactionOverrideSchema = z.object({
  enabled: enabledField.optional(),
  compactAtPercent: compactAtPercentField.optional(),
  keepRecentPercent: keepRecentPercentField.optional(),
  compactAtTokens: compactAtTokensField.optional(),
});

export type CompactionOverride = z.infer<typeof compactionOverrideSchema>;

/** The keep-gap message when the resolved settings violate it, else undefined. */
export function compactionKeepGapError(cfg: ResolvedCompaction): string | undefined {
  return cfg.keepRecentPercent <= cfg.compactAtPercent - 20 ? undefined : COMPACTION_KEEP_GAP_MESSAGE;
}

/** New object; never mutates. `compactAtTokens` comes from the override only (never inherited). */
export function mergeCompaction(base: ResolvedCompaction, override?: CompactionOverride): ResolvedCompaction {
  return {
    enabled: override?.enabled ?? base.enabled,
    compactAtPercent: override?.compactAtPercent ?? base.compactAtPercent,
    keepRecentPercent: override?.keepRecentPercent ?? base.keepRecentPercent,
    ...(override?.compactAtTokens !== undefined ? { compactAtTokens: override.compactAtTokens } : {}),
  };
}

/** Applies the defaults to a raw settings object. Throws a ZodError on an invalid one. */
export function resolveCompaction(input?: unknown): ResolvedCompaction {
  return compactionSettingsSchema.parse(input);
}
