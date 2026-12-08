import { describe, expect, test } from "bun:test";
import * as internal from "@nathapp/nax-agent/internal";
import {
  COMPACTION_KEEP_GAP_MESSAGE,
  type CompactionOverride,
  compactionKeepGapError,
  compactionOverrideSchema,
  compactionSettingsSchema,
  DEFAULT_COMPACTION,
  mergeCompaction,
  resolveCompaction,
} from "#src/native/session/compaction-settings";

const BASE = { enabled: true, compactAtPercent: 90, keepRecentPercent: 30 };

describe("mergeCompaction", () => {
  test("AC-1: an override percentage replaces the base", () => {
    expect(mergeCompaction(BASE, { compactAtPercent: 80 })).toEqual({
      enabled: true,
      compactAtPercent: 80,
      keepRecentPercent: 30,
    });
  });

  test("AC-2: override enabled false wins", () => {
    expect(mergeCompaction(BASE, { enabled: false }).enabled).toBe(false);
  });

  test("AC-3: override keepRecentPercent wins", () => {
    expect(mergeCompaction(BASE, { keepRecentPercent: 10 }).keepRecentPercent).toBe(10);
  });

  test("AC-4: the base cap is never inherited", () => {
    const out = mergeCompaction({ ...BASE, compactAtTokens: 150_000 }, { compactAtPercent: 80 });
    expect(out).not.toHaveProperty("compactAtTokens");
  });

  test("AC-5: an override cap of 0 is kept", () => {
    expect(mergeCompaction({ ...BASE, compactAtTokens: 150_000 }, { compactAtTokens: 0 }).compactAtTokens).toBe(0);
  });

  test("AC-6: an override cap applies over a base without one", () => {
    expect(mergeCompaction(BASE, { compactAtTokens: 100_000 }).compactAtTokens).toBe(100_000);
  });

  test("AC-7: no override returns the base percentages and no cap", () => {
    const out = mergeCompaction({ ...BASE, compactAtTokens: 150_000 });
    expect(out).toEqual(BASE);
    expect(out).not.toHaveProperty("compactAtTokens");
  });

  test("AC-8: inputs are not mutated", () => {
    const base = { ...BASE, compactAtTokens: 150_000 };
    const override: CompactionOverride = { compactAtPercent: 80, compactAtTokens: 0 };
    const out = mergeCompaction(base, override);
    expect(base).toEqual({ ...BASE, compactAtTokens: 150_000 });
    expect(override).toEqual({ compactAtPercent: 80, compactAtTokens: 0 });
    expect(out).not.toBe(base);
  });
});

describe("compactionOverrideSchema", () => {
  test("AC-9: an empty override parses to {}", () => {
    expect(compactionOverrideSchema.parse({})).toEqual({});
  });

  test("AC-10: out-of-range and non-integer percentages fail", () => {
    for (const input of [{ compactAtPercent: 49 }, { keepRecentPercent: 80 }, { compactAtPercent: 90.5 }]) {
      expect(compactionOverrideSchema.safeParse(input).success).toBe(false);
    }
  });

  test("AC-11: a cap below the minimum fails with the message", () => {
    const bad = compactionOverrideSchema.safeParse({ compactAtTokens: 5000 });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe("compactAtTokens must be 0 (off) or at least 10000");
  });

  test("AC-12: no cross-field rule", () => {
    expect(compactionOverrideSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 60 }).success).toBe(true);
  });
});

describe("compactionKeepGapError", () => {
  test("AC-13: a too-small gap returns the message", () => {
    expect(COMPACTION_KEEP_GAP_MESSAGE).toBe("keepRecentPercent must be at least 20 points below compactAtPercent");
    expect(compactionKeepGapError({ enabled: true, compactAtPercent: 50, keepRecentPercent: 31 })).toBe(
      COMPACTION_KEEP_GAP_MESSAGE,
    );
  });

  test("AC-14: a sufficient gap returns undefined", () => {
    expect(compactionKeepGapError({ enabled: true, compactAtPercent: 50, keepRecentPercent: 30 })).toBeUndefined();
  });

  test("AC-15: the settings schema reports the shared message", () => {
    const bad = compactionSettingsSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 60 });
    expect(bad.error?.issues[0]?.message).toBe(COMPACTION_KEEP_GAP_MESSAGE);
  });
});

describe("internal entry", () => {
  test("AC-16: the new names are importable from @nathapp/nax-agent/internal", () => {
    expect(internal.compactionOverrideSchema).toBe(compactionOverrideSchema);
    expect(internal.compactionKeepGapError).toBe(compactionKeepGapError);
    expect(internal.COMPACTION_KEEP_GAP_MESSAGE).toBe(COMPACTION_KEEP_GAP_MESSAGE);
    expect(internal.mergeCompaction(BASE, { compactAtPercent: 80 })).toEqual({
      enabled: true,
      compactAtPercent: 80,
      keepRecentPercent: 30,
    });
  });
});

describe("compaction settings", () => {
  test("the defaults are enabled at 90% with 30% kept", () => {
    expect(DEFAULT_COMPACTION).toEqual({ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 });
  });

  test("resolveCompaction applies the defaults to an absent or partial input", () => {
    expect(resolveCompaction()).toEqual(DEFAULT_COMPACTION);
    expect(resolveCompaction(undefined)).toEqual(DEFAULT_COMPACTION);
    expect(resolveCompaction({})).toEqual(DEFAULT_COMPACTION);
    expect(resolveCompaction({ enabled: false })).toEqual({ ...DEFAULT_COMPACTION, enabled: false });
    expect(resolveCompaction({ compactAtPercent: 80 })).toEqual({ ...DEFAULT_COMPACTION, compactAtPercent: 80 });
  });

  test("resolveCompaction does not hand out the shared default object", () => {
    expect(resolveCompaction()).not.toBe(DEFAULT_COMPACTION);
  });

  test("compactAtPercent must be an integer from 50 to 99", () => {
    for (const compactAtPercent of [49, 100, 75.5]) {
      expect(compactionSettingsSchema.safeParse({ compactAtPercent }).success).toBe(false);
    }
    expect(compactionSettingsSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 30 }).success).toBe(true);
    expect(compactionSettingsSchema.safeParse({ compactAtPercent: 99 }).success).toBe(true);
  });

  test("keepRecentPercent must be an integer from 5 to 79", () => {
    for (const keepRecentPercent of [4, 80, 10.5]) {
      expect(compactionSettingsSchema.safeParse({ compactAtPercent: 99, keepRecentPercent }).success).toBe(false);
    }
    expect(compactionSettingsSchema.safeParse({ keepRecentPercent: 5 }).success).toBe(true);
    expect(compactionSettingsSchema.safeParse({ compactAtPercent: 99, keepRecentPercent: 79 }).success).toBe(true);
  });

  test("keepRecentPercent must sit at least 20 points below compactAtPercent", () => {
    const bad = compactionSettingsSchema.safeParse({ compactAtPercent: 50, keepRecentPercent: 60 });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe("keepRecentPercent must be at least 20 points below compactAtPercent");
    expect(compactionSettingsSchema.safeParse({ compactAtPercent: 90, keepRecentPercent: 70 }).success).toBe(true);
    expect(compactionSettingsSchema.safeParse({ compactAtPercent: 90, keepRecentPercent: 71 }).success).toBe(false);
  });

  test("resolveCompaction throws on an invalid input", () => {
    expect(() => resolveCompaction({ compactAtPercent: 10 })).toThrow();
  });

  test("a non-boolean enabled is rejected", () => {
    expect(compactionSettingsSchema.safeParse({ enabled: "yes" }).success).toBe(false);
  });

  test("AC-10: resolveCompaction carries an explicit token cap with the default percentages", () => {
    expect(resolveCompaction({ compactAtTokens: 200_000 })).toEqual({
      ...DEFAULT_COMPACTION,
      compactAtTokens: 200_000,
    });
  });

  test("AC-11: resolveCompaction(undefined) has no token cap", () => {
    expect(resolveCompaction(undefined)).not.toHaveProperty("compactAtTokens");
  });

  test("AC-12: a negative token cap is rejected", () => {
    expect(compactionSettingsSchema.safeParse({ compactAtTokens: -1 }).success).toBe(false);
  });

  test("AC-13: a cap below the minimum is rejected with the documented message", () => {
    const bad = compactionSettingsSchema.safeParse({ compactAtTokens: 5_000 });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toBe("compactAtTokens must be 0 (off) or at least 10000");
  });

  test("AC-14: a cap of 0 (off) is accepted", () => {
    expect(compactionSettingsSchema.safeParse({ compactAtTokens: 0 }).success).toBe(true);
    expect(compactionSettingsSchema.safeParse({ compactAtTokens: 10_000 }).success).toBe(true);
    expect(compactionSettingsSchema.safeParse({ compactAtTokens: 10_000.5 }).success).toBe(false);
  });
});
