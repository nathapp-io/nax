import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseModelSpec } from "@nathapp/nax-agent";
import { assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { loadConfig, loadConfigForWorkdir, resolveConfiguredModel } from "@/config";

describe("loadConfig — explicit tier selector refusals", () => {
  let root: string;
  let originalGlobalDir: string | undefined;

  beforeEach(async () => {
    root = makeTempDir("nax-model-selectors-");
    await mkdir(join(root, ".nax"), { recursive: true });
    originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = join(root, ".global-nax");
  });

  afterEach(() => {
    cleanupTempDir(root);
    if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
  });

  test.each([
    [{ model: "powerful", effort: 1 }, /effort.*model/],
    [{ tier: "powerful", effort: 1 }, /effort.*string/],
    [{ tier: 1 }, /tier.*string/],
    [{ model: false, tier: "powerful" }, /tier.*model/],
    [{ tier: "powerful", effort: "[low]" }, /effort.*bracket/],
    [{ tier: "powerful", effort: "high]" }, /effort.*bracket/],
  ] as const)("names the path and offending keys for %j", async (choice, diagnostic) => {
    const plan = { model: { agent: "claude", ...choice } };
    await Bun.write(join(root, ".nax", "config.json"), JSON.stringify({ plan }));
    const err = await loadConfig(root).catch((e: unknown) => e);
    assertNaxError(err, "invalid selector");
    expect(err.code).toBe("CONFIG_SCHEMA_INVALID");
    expect(err.message).toContain("plan.model");
    expect(err.message).toMatch(diagnostic);
  });

  test("an explicit effort survives resolution and model-spec parsing", async () => {
    const plan = { model: { agent: "claude", tier: "powerful", effort: "low" } };
    await Bun.write(join(root, ".nax", "config.json"), JSON.stringify({ plan }));
    const config = await loadConfig(root);
    const { modelDef } = resolveConfiguredModel(config.models, "claude", config.plan.model, "claude");
    expect(parseModelSpec(modelDef.model)).toEqual({ model: "opus", effort: "low" });
  });

  test("a null models reset restores built-in tiers before legacy conversion", async () => {
    const plan = { model: { agent: "claude", model: "powerful" } };
    await Bun.write(join(root, ".nax", "config.json"), JSON.stringify({ plan, models: null }));
    const config = await loadConfig(root);
    expect(config.plan.model).toEqual({ agent: "claude", tier: "powerful" });
    const resolved = resolveConfiguredModel(config.models, "claude", config.plan.model, "claude");
    expect(resolved.modelDef.model).toBe("opus");
  });

  test("AC-3: plan.model naming both tier and model is refused with the path and both keys", async () => {
    await Bun.write(
      join(root, ".nax", "config.json"),
      JSON.stringify({ plan: { model: { agent: "native", tier: "powerful", model: "powerful" } } }),
    );

    const err = await loadConfig(root).catch((e: unknown) => e);
    assertNaxError(err, "loadConfig rejection on a selector naming both tier and model");
    expect(err.code).toBe("CONFIG_SCHEMA_INVALID");
    expect(err.message).toContain("plan.model");
    expect(err.message).toContain("tier");
    expect(err.message).toContain("model");
  });

  test("AC-4: plan.model naming model together with effort is refused with the path and effort", async () => {
    await Bun.write(
      join(root, ".nax", "config.json"),
      JSON.stringify({ plan: { model: { agent: "native", model: "powerful", effort: "high" } } }),
    );

    const err = await loadConfig(root).catch((e: unknown) => e);
    assertNaxError(err, "loadConfig rejection on effort alongside model");
    expect(err.code).toBe("CONFIG_SCHEMA_INVALID");
    expect(err.message).toContain("plan.model");
    expect(err.message).toContain("effort");
  });
});

describe("loadConfig — the old spelling is converted at load (US-003)", () => {
  let root: string;
  let originalGlobalDir: string | undefined;

  beforeEach(async () => {
    root = makeTempDir("nax-model-selectors-convert-");
    await mkdir(join(root, ".nax"), { recursive: true });
    originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = join(root, ".global-nax");
  });

  afterEach(() => {
    cleanupTempDir(root);
    if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
  });

  test("AC-1: plan.model written with a tier name loads as the explicit tier selector", async () => {
    await Bun.write(
      join(root, ".nax", "config.json"),
      JSON.stringify({ plan: { model: { agent: "native", model: "powerful" } } }),
    );

    const config = await loadConfig(root);

    expect(config.plan.model).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-10: a package's review.semantic.model written with a tier name loads as the explicit tier", async () => {
    await Bun.write(join(root, ".nax", "config.json"), JSON.stringify({}));
    await Bun.write(
      join(root, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ review: { semantic: { model: { agent: "native", model: "fast" } } } }),
    );

    const config = await loadConfigForWorkdir(join(root, ".nax", "config.json"), "packages/api");

    expect(config.review.semantic?.model).toEqual({ agent: "native", tier: "fast" });
  });

  test("AC-11: a tier a profile declares is recognised in the project's plan.model", async () => {
    await Bun.write(
      join(root, ".nax", "config.json"),
      JSON.stringify({ plan: { model: { agent: "native", model: "cheap" } } }),
    );
    await Bun.write(
      join(root, ".nax", "profiles", "cheap.json"),
      JSON.stringify({ models: { native: { cheap: "anthropic/claude-sonnet-5" } } }),
    );

    const config = await loadConfig(root, { profile: "cheap" });

    expect(config.plan.model).toEqual({ agent: "native", tier: "cheap" });
  });
});
