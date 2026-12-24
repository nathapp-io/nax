import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { loadConfig } from "@/config/loader";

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
