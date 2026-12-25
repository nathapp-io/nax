import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { createConfigWarnDedupe } from "@/config/compat-shims";
import { _clearRootConfigCache, loadConfig, parseMergedConfig } from "@/config/loader";
import { deepMergeConfig } from "@/config/merger";
import { validatePackageConfig } from "@/config/package-layer";
import { DEFAULT_CONFIG } from "@/config/schema";
import { foldExtraStripEnvVars } from "@/config/strip-env-fold";

describe("foldExtraStripEnvVars", () => {
  test("appends extras uniquely, preserves extras, and does not mutate input", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.quality.stripEnvVars = ["A"];
    config.quality.extraStripEnvVars = ["B", "A", "C"];
    const result = foldExtraStripEnvVars(config);
    expect(result.quality.stripEnvVars).toEqual(["A", "B", "C"]);
    expect(result.quality.extraStripEnvVars).toEqual(["B", "A", "C"]);
    expect(config.quality.stripEnvVars).toEqual(["A"]);
  });

  test("keeps an empty extra list unchanged", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.quality.stripEnvVars = ["A"];
    config.quality.extraStripEnvVars = [];
    expect(foldExtraStripEnvVars(config).quality.stripEnvVars).toEqual(["A"]);
  });

  test("adds extras when the base strip list is empty", () => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.quality.stripEnvVars = [];
    config.quality.extraStripEnvVars = ["B"];
    expect(foldExtraStripEnvVars(config).quality.stripEnvVars).toEqual(["B"]);
  });
});

describe("extra strip env config validation", () => {
  test("parseMergedConfig folds extras after the default strip list", () => {
    const base: Record<string, unknown> = { ...DEFAULT_CONFIG };
    const merged = deepMergeConfig<Record<string, unknown>>(base, {
      quality: { extraStripEnvVars: ["HOST_ONLY_TOKEN"] },
    });
    expect(parseMergedConfig(merged).quality.stripEnvVars).toEqual([
      ...DEFAULT_CONFIG.quality.stripEnvVars,
      "HOST_ONLY_TOKEN",
    ]);
  });

  test("parseMergedConfig folds extras after a replaced strip list", () => {
    const base: Record<string, unknown> = { ...DEFAULT_CONFIG };
    const merged = deepMergeConfig<Record<string, unknown>>(base, {
      quality: { stripEnvVars: [], extraStripEnvVars: ["HOST_ONLY_TOKEN"] },
    });
    expect(parseMergedConfig(merged).quality.stripEnvVars).toEqual(["HOST_ONLY_TOKEN"]);
  });

  test("validatePackageConfig folds extras", () => {
    const raw: Record<string, unknown> = {
      ...DEFAULT_CONFIG,
      quality: { ...DEFAULT_CONFIG.quality, stripEnvVars: ["A"], extraStripEnvVars: ["B"] },
    };
    expect(validatePackageConfig(raw, "pkg", [], createConfigWarnDedupe()).quality.stripEnvVars).toEqual(["A", "B"]);
  });

  const tempDirs: string[] = [];
  const originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) cleanupTempDir(dir);
    if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
    _clearRootConfigCache();
  });

  async function loadProject(config: unknown, cliOverrides?: Record<string, unknown>) {
    const dir = makeTempDir("nax-extra-strip-");
    tempDirs.push(dir);
    mkdirSync(join(dir, ".nax"), { recursive: true });
    await Bun.write(join(dir, ".nax", "config.json"), JSON.stringify(config));
    process.env.NAX_GLOBAL_CONFIG_DIR = join(dir, ".global-nax");
    _clearRootConfigCache();
    return loadConfig(dir, cliOverrides);
  }

  test("loadConfig includes project extras with default strip names", async () => {
    const config = await loadProject({ quality: { extraStripEnvVars: ["HOST_ONLY_TOKEN"] } });
    expect(config.quality.stripEnvVars).toContain("GITHUB_TOKEN");
    expect(config.quality.stripEnvVars).toContain("HOST_ONLY_TOKEN");
  });

  test("loadConfig merges project and CLI extras", async () => {
    const config = await loadProject(
      { quality: { extraStripEnvVars: ["PROJECT_ONLY"] } },
      { quality: { extraStripEnvVars: ["CLI_ONLY"] } },
    );
    expect(config.quality.stripEnvVars).toContain("PROJECT_ONLY");
    expect(config.quality.stripEnvVars).toContain("CLI_ONLY");
  });

  test("loadConfig folds project extras after CLI strip replacement", async () => {
    const config = await loadProject(
      { quality: { extraStripEnvVars: ["PROJECT_ONLY"] } },
      { quality: { stripEnvVars: ["CLI_REPLACED"] } },
    );
    expect(config.quality.stripEnvVars).toEqual(["CLI_REPLACED", "PROJECT_ONLY"]);
  });

  test("loadConfig rejects non-string extras with the field path", async () => {
    await expect(loadProject({ quality: { extraStripEnvVars: [7] } })).rejects.toMatchObject({
      code: "CONFIG_SCHEMA_INVALID",
      message: expect.stringContaining("quality.extraStripEnvVars"),
    });
  });
});
