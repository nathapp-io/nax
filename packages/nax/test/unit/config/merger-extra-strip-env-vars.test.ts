import { describe, expect, test } from "bun:test";
import { FIELD_DESCRIPTIONS } from "@/cli/config-descriptions";
import { deepMergeConfig } from "@/config/merger";
import { NaxConfigSchema } from "@/config/schemas";
import { QualityConfigSchema } from "@/config/schemas-execution";

describe("quality.extraStripEnvVars", () => {
  test("defaults and validates names", () => {
    expect(QualityConfigSchema.parse({}).extraStripEnvVars).toEqual([]);
    expect(NaxConfigSchema.parse({}).quality.extraStripEnvVars).toEqual([]);
    expect(QualityConfigSchema.parse({ extraStripEnvVars: ["HOST_ONLY_TOKEN"] }).extraStripEnvVars).toEqual([
      "HOST_ONLY_TOKEN",
    ]);
    const empty = QualityConfigSchema.safeParse({ extraStripEnvVars: [""] });
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error.issues[0]?.path[0]).toBe("extraStripEnvVars");
    const scalar = QualityConfigSchema.safeParse({ extraStripEnvVars: "HOST_ONLY_TOKEN" });
    expect(scalar.success).toBe(false);
    if (!scalar.success) expect(scalar.error.issues[0]?.path).toEqual(["extraStripEnvVars"]);
  });

  test("merges uniquely, preserves lower values for empty/null, and is immutable", () => {
    const base = { quality: { extraStripEnvVars: ["A", "B"] } };
    expect(deepMergeConfig(base, { quality: { extraStripEnvVars: ["B", "C"] } }).quality.extraStripEnvVars).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(base.quality.extraStripEnvVars).toEqual(["A", "B"]);
    expect(
      deepMergeConfig({ quality: {} }, { quality: { extraStripEnvVars: ["A", "A"] } }).quality.extraStripEnvVars,
    ).toEqual(["A"]);
    expect(
      deepMergeConfig({ quality: { extraStripEnvVars: ["A"] } }, { quality: { extraStripEnvVars: [] } }).quality
        .extraStripEnvVars,
    ).toEqual(["A"]);
    expect(
      deepMergeConfig({ quality: { extraStripEnvVars: ["A"] } }, { quality: { extraStripEnvVars: null } }).quality
        .extraStripEnvVars,
    ).toEqual(["A"]);
  });

  test("limits special merge behavior to the new quality path", () => {
    expect(
      deepMergeConfig({ quality: { stripEnvVars: ["A"] } }, { quality: { stripEnvVars: ["B"] } }).quality.stripEnvVars,
    ).toEqual(["B"]);
    expect(
      deepMergeConfig({ quality: { stripEnvVars: ["A"] } }, { quality: { stripEnvVars: null } }).quality,
    ).not.toHaveProperty("stripEnvVars");
    const otherMerge = deepMergeConfig<{ other: { extraStripEnvVars: string[] } }>(
      { other: { extraStripEnvVars: ["A"] } },
      { other: { extraStripEnvVars: ["B"] } },
    );
    expect(otherMerge.other.extraStripEnvVars).toEqual(["B"]);
  });

  test("describes the new setting", () => {
    expect(FIELD_DESCRIPTIONS["quality.extraStripEnvVars"]?.length).toBeGreaterThan(0);
  });
});
