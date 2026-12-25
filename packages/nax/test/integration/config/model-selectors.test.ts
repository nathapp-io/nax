import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { parseModelSpec } from "@nathapp/nax-agent";
import { assertDefined, assertNaxError, cleanupTempDir, makeTempDir } from "@test/helpers";
import { _configMigrateDeps, configMigrateCommand } from "@/cli/config-migrate";
import {
  loadConfig,
  loadConfigForWorkdir,
  loadPackageOverrideWithConfig,
  packageConfigCache,
  resolveConfiguredModel,
} from "@/config";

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

  test("a null models reset restores the built-in tiers", async () => {
    const plan = { model: { agent: "claude", tier: "powerful" } };
    await Bun.write(join(root, ".nax", "config.json"), JSON.stringify({ plan, models: null }));
    const config = await loadConfig(root);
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

describe("loadConfig — a tier named in model, and migrating it (#3228)", () => {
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

  async function write(path: string, value: unknown) {
    await Bun.write(join(root, path), JSON.stringify(value));
  }

  async function read(path: string): Promise<Record<string, unknown>> {
    return await Bun.file(join(root, path)).json();
  }

  async function expectRefused(load: Promise<unknown>, path: string) {
    const err = await load.catch((e: unknown) => e);
    assertNaxError(err, `refused selector at ${path}`);
    expect(err.message).toContain(`${path}: `);
    expect(err.message).toContain("names a tier");
    return err;
  }

  async function migrate() {
    const code = await configMigrateCommand({ dir: root, write: true }, { ..._configMigrateDeps, writeOut: () => {} });
    expect(code).toBe(0);
  }

  test("global local choice replaces a legacy reviewer before the autoFlow shim lifts it", async () => {
    const legacy = (quality: unknown) => ({ finish: { autoFlow: { reviewers: { quality } } } });
    await write(".global-nax/config.json", legacy({ agent: "claude", model: "sonnet" }));
    await write(".global-nax/config.local.json", legacy({ tier: "fast" }));
    const config = await loadConfig(root);
    expect(config.finish?.reviewers?.quality).toEqual({ agent: "claude", tier: "fast" });
  });

  test("both package loaders resolve a profile models reset against built-in tiers", async () => {
    await write(".nax/config.json", { agent: { default: "claude" }, models: { claude: { powerful: null } } });
    await write(".nax/mono/api/config.json", { profile: "reset" });
    // Select a global profile at package scope: its null reaches the package merge
    // rather than being consumed by loadProfile's project-over-global merge.
    await write(".global-nax/profiles/reset.json", {
      models: null,
      review: { semantic: { model: { agent: "claude", tier: "powerful" } } },
    });
    const workdir = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    const registry = await loadPackageOverrideWithConfig({
      repoRoot: root,
      packageDir: "api",
      rootConfig: await loadConfig(root),
    });
    assertDefined(registry, "package override");
    for (const config of [workdir, registry.config]) {
      const choice = config.review.semantic?.model;
      assertDefined(choice, "semantic review selector");
      expect(choice).toEqual({ agent: "claude", tier: "powerful" });
      expect(resolveConfiguredModel(config.models, "claude", choice, "claude").modelDef.model).toBe("opus");
    }
  });

  test("migration preserves a project profile pin when project-local config deletes its tier", async () => {
    const pin = { agent: "claude", model: "opus" };
    await write(".nax/config.json", { models: { claude: { opus: "sonnet" } } });
    await write(".nax/config.local.json", { models: { claude: { opus: null } } });
    await write(".nax/profiles/work.json", { plan: { model: pin } });
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(pin);
    await migrate();
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(pin);
  });

  test("migration checks the agent that locally inherits the shared choice", async () => {
    await write(".nax/config.json", {
      models: { pi: { opus: "sonnet" } },
      plan: { model: { agent: "pi", model: "opus" } },
    });
    await write(".nax/config.local.json", { plan: { model: { agent: "claude" } } });
    const pin = { agent: "claude", model: "opus" };
    expect((await loadConfig(root)).plan.model).toEqual(pin);
    await migrate();
    expect((await loadConfig(root)).plan.model).toEqual(pin);
  });

  test("migration respects a package models:null inheriting a root with a deleted tier", async () => {
    const pin = { agent: "claude", model: "powerful" };
    await write(".nax/config.json", { agent: { default: "claude" }, models: { claude: { powerful: null } } });
    await write(".nax/mono/api/config.json", { models: null, review: { semantic: { model: pin } } });
    await migrate();
    const config = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    expect(config.review.semantic?.model).toEqual(pin);
  });

  test.each([false, true])("migration honors local removals for package selectors (profile: %s)", async (profile) => {
    const pin = { agent: "claude", model: "opus" };
    const selection = { review: { semantic: { model: pin } } };
    await write(".global-nax/config.json", { models: { claude: { opus: "sonnet" } } });
    await write(".global-nax/config.local.json", { models: { claude: { opus: null } } });
    await write(".nax/config.json", {});
    await write(".nax/mono/api/config.json", profile ? { profile: "work" } : selection);
    if (profile) await write("api/.nax/profiles/work.json", selection);
    await migrate();
    const config = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    expect(config.review.semantic?.model).toEqual(pin);
  });

  // #3224: the migration must replay the loader's own merges, never approximate them.
  test("migration leaves a pin alone when a package declares a legacy flat models map", async () => {
    const pin = { agent: "claude", model: "opus" };
    await write(".nax/config.json", { agent: { default: "claude" } });
    await write(".nax/mono/api/config.json", { models: { opus: "sonnet" }, review: { semantic: { model: pin } } });
    const load = () => loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    expect((await load()).review.semantic?.model).toEqual(pin);
    await migrate();
    packageConfigCache.clear();
    expect((await load()).review.semantic?.model).toEqual(pin);
    expect((await read(".nax/mono/api/config.json")).review).toEqual({ semantic: { model: pin } });
  });

  test("migration consumes a project profile's models:null before it reaches the root", async () => {
    const pin = { agent: "claude", model: "powerful" };
    await write(".nax/config.json", { agent: { default: "claude" }, models: { claude: { powerful: null } } });
    await write(".nax/profiles/work.json", { models: null, plan: { model: pin } });
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(pin);
    await migrate();
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(pin);
  });

  test("migration reads a project profile over the global profile of the same name", async () => {
    await write(".nax/config.json", {});
    await write(".global-nax/profiles/work.json", { models: { claude: { cheap: "sonnet" } } });
    await write(".nax/profiles/work.json", { plan: { model: { agent: "claude", model: "cheap" } } });
    const tier = { agent: "claude", tier: "cheap" };
    await expectRefused(loadConfig(root, { profile: "work" }), "plan.model");
    await migrate();
    expect((await read(".nax/profiles/work.json")).plan).toEqual({ model: tier });
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(tier);
  });

  test("migration rewrites a shared selector whose choice the local overlay replaces", async () => {
    await write(".nax/config.json", {
      models: { pi: { opus: "sonnet" } },
      plan: { model: { agent: "pi", model: "opus" } },
    });
    const pin = { agent: "claude", model: "opus" };
    await write(".nax/config.local.json", { plan: { model: pin } });
    expect((await loadConfig(root)).plan.model).toEqual(pin);
    await migrate();
    expect((await read(".nax/config.json")).plan).toEqual({ model: { agent: "pi", tier: "opus" } });
    expect((await loadConfig(root)).plan.model).toEqual(pin);
  });

  test.each([
    ["the selector", { semantic: { model: null } }],
    ["the review section", null],
  ])("both package loaders agree when a profile resets models and %s", async (_name, review) => {
    await write(".nax/config.json", {
      models: { claude: { custom: "sonnet" } },
      review: { semantic: { model: { agent: "claude", tier: "custom" } } },
    });
    await write(".nax/mono/api/config.json", { profile: "reset" });
    await write(".global-nax/profiles/reset.json", { models: null, review });
    const workdir = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    const registry = await loadPackageOverrideWithConfig({
      repoRoot: root,
      packageDir: "api",
      rootConfig: await loadConfig(root),
    });
    assertDefined(registry, "package override");
    expect(registry.config.models).toEqual(workdir.models);
    expect(registry.config.review.semantic).toEqual(workdir.review.semantic);
  });

  // #3225: the loader always applies a profile the config file names, so the migration must see it.
  test.each([
    ["switches the agent", "pi", { plan: { model: { agent: "claude" } } }, { agent: "claude", model: "opus" }],
    ["removes the tier", "claude", { models: { claude: { opus: null } } }, { agent: "claude", model: "opus" }],
  ])("migration leaves a selector alone when the named profile %s", async (_name, agent, profile, loaded) => {
    const plan = { model: { agent, model: "opus" } };
    await write(".nax/config.json", { profile: "work", models: { [agent]: { opus: "sonnet" } }, plan });
    await write(".nax/profiles/work.json", profile);
    expect((await loadConfig(root)).plan.model).toEqual(loaded);
    await migrate();
    expect((await read(".nax/config.json")).plan).toEqual(plan);
    expect((await loadConfig(root)).plan.model).toEqual(loaded);
  });

  test.each(["root", "package"])("migration honors a %s-named profile for a package selector", async (scope) => {
    const review = { semantic: { model: { agent: "claude", model: "opus" } } };
    const named = { profile: "work" };
    await write(".nax/config.json", { models: { claude: { opus: "sonnet" } }, ...(scope === "root" ? named : {}) });
    await write(".nax/mono/api/config.json", { review, ...(scope === "package" ? named : {}) });
    await write(".global-nax/profiles/work.json", { models: { claude: { opus: null } } });
    await migrate();
    expect((await read(".nax/mono/api/config.json")).review).toEqual(review);
    const config = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    expect(config.review.semantic?.model).toEqual(review.semantic.model);
  });

  test("migration checks a named profile together with the rest of its chain", async () => {
    const plan = { model: { agent: "claude", model: "opus" } };
    await write(".nax/config.json", { profile: "work,last", models: { claude: { opus: "sonnet" } } });
    await write(".nax/profiles/work.json", { plan });
    await write(".nax/profiles/last.json", { models: { claude: { opus: null } } });
    await migrate();
    expect((await read(".nax/profiles/work.json")).plan).toEqual(plan);
    expect((await loadConfig(root)).plan.model).toEqual(plan.model);
  });

  test("a named profile does not hide what the local overlay does under another profile", async () => {
    const plan = { model: { agent: "pi", model: "opus" } };
    await write(".nax/config.json", { profile: "work", models: { pi: { opus: "sonnet" } }, plan });
    await write(".nax/config.local.json", { plan: { model: { agent: "claude" } } });
    await write(".nax/profiles/work.json", { plan: { model: "fast" } });
    await write(".nax/profiles/ci.json", {});
    await migrate();
    expect((await read(".nax/config.json")).plan).toEqual(plan);
    const loaded = await loadConfig(root, { profile: "ci" });
    expect(loaded.plan.model).toEqual({ agent: "claude", model: "opus" });
  });

  test("a profile named locally does not hide the one the shared config names", async () => {
    const plan = { model: { agent: "pi", model: "opus" } };
    await write(".nax/config.json", { profile: "work", models: { pi: { opus: "sonnet" } }, plan });
    await write(".nax/config.local.json", { profile: "mine" });
    await write(".nax/profiles/work.json", { plan: { model: { agent: "claude" } } });
    await write(".nax/profiles/mine.json", {});
    await migrate();
    expect((await read(".nax/config.json")).plan).toEqual(plan);
  });

  test("a tier only the named profile declares never authorizes a rewrite", async () => {
    const plan = { model: { agent: "native", model: "cheap" } };
    await write(".nax/config.json", { profile: "cheap", plan });
    await write(".nax/profiles/cheap.json", { models: { native: { cheap: "anthropic/claude-sonnet-5" } } });
    await migrate();
    expect((await read(".nax/config.json")).plan).toEqual(plan);
  });

  test("migration skips a project profile whose global base sits behind a symlinked directory", async () => {
    const plan = { model: { agent: "claude", model: "powerful" } };
    await write(".nax/config.json", { agent: { default: "claude" } });
    await write("elsewhere/work.json", { models: { claude: { powerful: null } } });
    await mkdir(join(root, ".global-nax"), { recursive: true });
    await symlink(join(root, "elsewhere"), join(root, ".global-nax", "profiles"));
    await write(".nax/profiles/work.json", { plan });
    const deps = { ..._configMigrateDeps, writeOut: () => {}, writeErr: () => {} };
    expect(await configMigrateCommand({ dir: root, write: true }, deps)).toBe(1);
    expect((await read(".nax/profiles/work.json")).plan).toEqual(plan);
    expect((await loadConfig(root, { profile: "work" })).plan.model).toEqual(plan.model);
  });

  async function loadBoth() {
    const rootConfig = await loadConfig(root);
    const workdir = await loadConfigForWorkdir(join(root, ".nax/config.json"), "api");
    const registry = await loadPackageOverrideWithConfig({ repoRoot: root, packageDir: "api", rootConfig });
    assertDefined(registry, "package override");
    return { rootConfig, workdir, registry: registry.config };
  }

  const custom = { agent: "claude", tier: "custom" };
  test.each([
    [{ plan: { model: custom } }, { plan: null }],
    [{ memory: { compact: { model: custom } } }, { memory: { compact: { model: null } } }],
    [{ bot: { models: { review: custom } } }, { bot: { models: { review: null } } }],
    [{ finish: { reviewers: { spec: custom } } }, { finish: { reviewers: { spec: null } } }],
  ])("the registry loads a package profile that resets models and %j", async (selection, reset) => {
    await write(".nax/config.json", { models: { claude: { custom: "sonnet" } }, ...selection });
    await write(".nax/mono/api/config.json", { profile: "reset" });
    await write(".global-nax/profiles/reset.json", { models: null, ...reset });
    const { rootConfig, workdir, registry } = await loadBoth();
    expect(registry.models).toEqual(workdir.models);
    // These sections belong to the root: the registry validates the reset but keeps the root's values.
    const { plan, memory, bot, finish } = registry;
    expect({ plan, memory, bot, finish }).toEqual({
      plan: rootConfig.plan,
      memory: rootConfig.memory,
      bot: rootConfig.bot,
      finish: rootConfig.finish,
    });
  });

  test("the registry keeps the root's plan when a package profile sets another", async () => {
    await write(".nax/config.json", { plan: { model: { agent: "claude", tier: "fast" } } });
    await write(".nax/mono/api/config.json", { profile: "own" });
    await write(".global-nax/profiles/own.json", { plan: { model: { agent: "claude", tier: "powerful" } } });
    expect((await loadBoth()).registry.plan.model).toEqual({ agent: "claude", tier: "fast" });
  });

  test("both package loaders drop the root's review commands when a profile nulls review", async () => {
    await write(".nax/config.json", { review: { commands: { test: "root-test" } } });
    await write(".nax/mono/api/config.json", { profile: "reset" });
    await write(".global-nax/profiles/reset.json", { review: null });
    const { workdir, registry } = await loadBoth();
    expect(registry.review.commands).toEqual(workdir.review.commands);
  });

  test("plan.model naming a tier is refused, and loads once migrated", async () => {
    await write(".nax/config.json", { plan: { model: { agent: "native", model: "powerful" } } });
    const err = await expectRefused(loadConfig(root), "plan.model");
    expect(err.code).toBe("CONFIG_SCHEMA_INVALID");
    expect(err.message).toContain("nax config migrate");

    await migrate();
    expect((await loadConfig(root)).plan.model).toEqual({ agent: "native", tier: "powerful" });
  });

  test("a package selector naming a tier is refused by both package loaders", async () => {
    await write(".nax/config.json", {});
    await write(".nax/mono/api/config.json", { review: { semantic: { model: { agent: "native", model: "fast" } } } });
    await expectRefused(loadConfigForWorkdir(join(root, ".nax/config.json"), "api"), "review.semantic.model");
    const rootConfig = await loadConfig(root);
    await expectRefused(
      loadPackageOverrideWithConfig({ repoRoot: root, packageDir: "api", rootConfig }),
      "review.semantic.model",
    );
  });

  test("a tier only a profile declares is refused in the project's plan.model", async () => {
    await write(".nax/config.json", { plan: { model: { agent: "native", model: "cheap" } } });
    await write(".nax/profiles/cheap.json", { models: { native: { cheap: "anthropic/claude-sonnet-5" } } });
    await expectRefused(loadConfig(root, { profile: "cheap" }), "plan.model");
  });
});
