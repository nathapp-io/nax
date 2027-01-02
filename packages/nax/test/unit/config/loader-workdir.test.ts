/**
 * Unit tests for loadConfigForWorkdir (MW-008, BUG-134)
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@test/helpers";
import { _clearRootConfigCache, loadConfigForWorkdir } from "@/config/loader";
import { _clearPackageConfigCache } from "@/config/package-config-cache";
import { addSink, getLogger, initLogger, resetLogger } from "@/logger";

/** Run `load` with a logger sink capturing every warning message it emits. */
async function captureWarnings<T>(load: () => Promise<T>): Promise<{ result: T; messages: string[] }> {
  const messages: string[] = [];
  resetLogger();
  initLogger({ level: "warn" });
  const removeSink = addSink((entry) => messages.push(entry.message));
  try {
    return { result: await load(), messages };
  } finally {
    removeSink();
    resetLogger();
  }
}

describe("loadConfigForWorkdir", () => {
  let tempDir: string;
  let originalGlobalDir: string | undefined;

  beforeEach(() => {
    tempDir = makeTempDir("nax-test-workdir-");
    mkdirSync(join(tempDir, ".nax"), { recursive: true });
    originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = join(tempDir, ".global-nax");
    _clearRootConfigCache();
    _clearPackageConfigCache();
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    if (originalGlobalDir === undefined) {
      process.env.NAX_GLOBAL_CONFIG_DIR = undefined;
    } else {
      process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
    }
  });

  test("returns root config when no packageDir provided", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath);

    expect(result.quality.commands.test).toBe("bun test");
  });

  test("returns root config when package config does not exist", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath, "packages/api");

    expect(result.quality.commands.test).toBe("bun test");
  });

  test("merges package quality.commands when package config exists", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test", typecheck: "bun run typecheck" } } }),
    );

    // Create package config at new location: .nax/mono/<packageDir>/config.json
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun run test:unit" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath, "packages/api");

    // Package test command overrides root
    expect(result.quality.commands.test).toBe("bun run test:unit");
    // Root typecheck preserved
    expect(result.quality.commands.typecheck).toBe("bun run typecheck");
  });

  test("story without workdir (no packageDir) uses root test command", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ quality: { commands: { test: "npm test" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath);

    expect(result.quality.commands.test).toBe("bun test");
  });

  test("BUG-134: logs info when package config not found (fallback to root)", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );

    const logger = getLogger();
    const infoSpy = spyOn(logger, "info");

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    await loadConfigForWorkdir(rootConfigPath, "packages/missing");

    const fallbackCall = infoSpy.mock.calls.find(
      (args) => typeof args[1] === "string" && args[1].includes("Per-package config not found"),
    );
    expect(fallbackCall).toBeDefined();
    expect(fallbackCall?.[2]).toMatchObject({ packageDir: "packages/missing" });

    infoSpy.mockRestore();
  });

  test("BUG-134: logs debug when packageDir is undefined (no per-package resolution)", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );

    const logger = getLogger();
    const debugSpy = spyOn(logger, "debug");

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    await loadConfigForWorkdir(rootConfigPath);

    const noWorkdirCall = debugSpy.mock.calls.find(
      (args) => typeof args[1] === "string" && args[1].includes("No packageDir"),
    );
    expect(noWorkdirCall).toBeDefined();

    debugSpy.mockRestore();
  });

  test("package config without quality.commands does not change test command", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "web"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "web", "config.json"),
      JSON.stringify({ routing: { router: { mode: "off" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath, "packages/web");

    expect(result.quality.commands.test).toBe("bun test");
  });

  test("caches root config: second call with same path skips I/O (same promise)", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test" } } }),
    );
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ quality: { commands: { test: "npm test" } } }),
    );
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "web"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "web", "config.json"),
      JSON.stringify({ quality: { commands: { test: "yarn test" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    // Two different packages load config with the same root path
    const [api, web] = await Promise.all([
      loadConfigForWorkdir(rootConfigPath, "packages/api"),
      loadConfigForWorkdir(rootConfigPath, "packages/web"),
    ]);

    expect(api.quality.commands.test).toBe("npm test");
    expect(web.quality.commands.test).toBe("yarn test");
  });

  test("caches root config: clearing cache allows fresh load after config file changes", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test v1" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const first = await loadConfigForWorkdir(rootConfigPath);
    expect(first.quality.commands.test).toBe("bun test v1");

    // Simulate config file change + cache clear
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ quality: { commands: { test: "bun test v2" } } }),
    );
    _clearRootConfigCache();

    const second = await loadConfigForWorkdir(rootConfigPath);
    expect(second.quality.commands.test).toBe("bun test v2");
  });

  test("per-package agent.protocol override is applied", async () => {
    writeFileSync(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ agent: { protocol: "acp", default: "claude" } }),
    );
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "pkg-a"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "pkg-a", "config.json"),
      JSON.stringify({ agent: { maxInteractionTurns: 5 } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath, "packages/pkg-a");

    expect(result.agent?.protocol).toBe("acp");
    expect(result.agent?.maxInteractionTurns).toBe(5);
  });

  test("per-package routing.router override is applied", async () => {
    writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({ routing: { router: { mode: "off" } } }));
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "ml"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "ml", "config.json"),
      JSON.stringify({ routing: { router: { mode: "shadow" } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    const result = await loadConfigForWorkdir(rootConfigPath, "packages/ml");

    expect(result.routing?.router?.mode).toBe("shadow");
  });

  // BUG-05: same gap for the legacy-rectification-key guard on the no-profile
  // path. `quality` is a mergeable (not root-only) section for per-package
  // overlays, so this key actually reaches the merged config, unlike
  // root-only sections such as autoMode.
  test("BUG-05: per-package overlay with no profile still rejects legacy quality.autofix.maxTotalAttempts", async () => {
    writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ quality: { autofix: { maxTotalAttempts: 3 } } }),
    );

    const rootConfigPath = join(tempDir, ".nax", "config.json");
    await expect(loadConfigForWorkdir(rootConfigPath, "packages/api")).rejects.toThrow(
      /quality\.autofix\.maxTotalAttempts/,
    );
  });

  // nax#1990 fix round 1 — a root-level chained command must warn exactly
  // once across an entire run, not once per `loadConfigForWorkdir` call.
  // `loadConfigForWorkdir` is called once per package/story
  // (iteration-runner.ts, parallel-batch.ts, runner-completion.ts), and the
  // root config load it wraps is cached per
  // `cacheKey` — but the per-package overlay validation used to re-run the
  // check against the ROOT-inherited value on every call, producing one
  // warning per story instead of one per run.
  describe("nax#1990 — quality.commands chain warning dedup across loadConfigForWorkdir calls", () => {
    test("a root-level-only chained command warns exactly once across multiple package resolutions", async () => {
      writeFileSync(
        join(tempDir, ".nax", "config.json"),
        JSON.stringify({ quality: { commands: { typecheck: "tsc --noEmit && tsc -p tsconfig.test.json" } } }),
      );
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
      writeFileSync(
        join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
        JSON.stringify({ routing: { router: { mode: "off" } } }),
      );
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "web"), { recursive: true });
      writeFileSync(
        join(tempDir, ".nax", "mono", "packages", "web", "config.json"),
        JSON.stringify({ routing: { router: { mode: "off" } } }),
      );

      const rootConfigPath = join(tempDir, ".nax", "config.json");
      const { messages: captured } = await captureWarnings(async () => {
        // Simulates a run resolving the same root-level chain across
        // several stories in several packages, as the real call sites do.
        await loadConfigForWorkdir(rootConfigPath, "packages/api");
        await loadConfigForWorkdir(rootConfigPath, "packages/api");
        await loadConfigForWorkdir(rootConfigPath, "packages/web");
      });

      const chainWarnings = captured.filter((msg) => msg.includes("quality.commands.typecheck"));
      expect(chainWarnings).toHaveLength(1);
    });

    test("a package-only chained command override is still caught", async () => {
      writeFileSync(
        join(tempDir, ".nax", "config.json"),
        JSON.stringify({ quality: { commands: { typecheck: "tsc --noEmit" } } }),
      );
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
      writeFileSync(
        join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
        JSON.stringify({ quality: { commands: { lint: "biome check && biome format" } } }),
      );

      const rootConfigPath = join(tempDir, ".nax", "config.json");
      const { messages: captured } = await captureWarnings(() => loadConfigForWorkdir(rootConfigPath, "packages/api"));

      const chainWarnings = captured.filter((msg) => msg.includes("quality.commands.lint"));
      expect(chainWarnings).toHaveLength(1);
    });

    test("a package profile's own chained command is still caught", async () => {
      writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
      writeFileSync(join(tempDir, ".nax", "mono", "packages", "api", "config.json"), JSON.stringify({ profile: "ci" }));
      const profilesDir = join(tempDir, "packages", "api", ".nax", "profiles");
      mkdirSync(profilesDir, { recursive: true });
      writeFileSync(join(profilesDir, "ci.json"), JSON.stringify({ quality: { commands: { test: "a && b" } } }));

      const rootConfigPath = join(tempDir, ".nax", "config.json");
      const { messages: captured } = await captureWarnings(() => loadConfigForWorkdir(rootConfigPath, "packages/api"));

      const chainWarnings = captured.filter((msg) => msg.includes("quality.commands.test"));
      expect(chainWarnings).toHaveLength(1);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Removed config keys in a per-package overlay
  //
  // `mergePackageConfig` carries only the sections in its mergeable whitelist,
  // so a removed key in any OTHER section (`acceptance`, a root-only section) is
  // dropped by the whitelist — silently — before the post-merge
  // `stripRemovedConfig` can warn about it. An acceptance-only package config
  // therefore used to resolve to the root config with no warning at all. The
  // strip has to run on the overlay layer BEFORE the merge.
  // ───────────────────────────────────────────────────────────────────────────

  describe("removed config keys in a per-package overlay", () => {
    const ACCEPTANCE_WARNING =
      'Config key "acceptance" has been removed — nothing reads this key since pipeline mode was removed. Remove it from your config.';

    function writePackageConfig(contents: object): void {
      const monoDir = join(tempDir, ".nax", "mono", "packages", "app");
      mkdirSync(monoDir, { recursive: true });
      writeFileSync(join(monoDir, "config.json"), JSON.stringify(contents));
    }

    function writePackageProfile(name: string, contents: object): void {
      const profilesDir = join(tempDir, "packages", "app", ".nax", "profiles");
      mkdirSync(profilesDir, { recursive: true });
      writeFileSync(join(profilesDir, `${name}.json`), JSON.stringify(contents));
    }

    test("an acceptance-only package overlay resolves without the section and warns once", async () => {
      writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
      writePackageConfig({ acceptance: { enabled: true, generateTests: true } });

      const { result, messages } = await captureWarnings(() =>
        loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/app"),
      );

      expect(Object.hasOwn(result, "acceptance")).toBe(false);
      expect(messages.filter((msg) => msg.includes("has been removed"))).toEqual([ACCEPTANCE_WARNING]);
    });

    test("a package profile that repeats the section adds no second warning", async () => {
      writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
      writePackageConfig({ profile: "legacy", acceptance: { enabled: true } });
      writePackageProfile("legacy", { acceptance: { generateTests: true } });

      const { result, messages } = await captureWarnings(() =>
        loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/app"),
      );

      expect(Object.hasOwn(result, "acceptance")).toBe(false);
      expect(messages.filter((msg) => msg.includes("has been removed"))).toEqual([ACCEPTANCE_WARNING]);
    });

    test("a package profile's legacy quality.autofix.maxTotalAttempts is still rejected, not stripped", async () => {
      writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
      writePackageConfig({ profile: "legacy" });
      writePackageProfile("legacy", { quality: { autofix: { maxTotalAttempts: 3 } } });

      await expect(loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/app")).rejects.toThrow(
        /quality\.autofix\.maxTotalAttempts/,
      );
    });

    test("a mergeable field in the same overlay still merges after the strip", async () => {
      writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({}));
      writePackageConfig({ acceptance: { enabled: true }, quality: { commands: { test: "bun test:app" } } });

      const { result } = await captureWarnings(() =>
        loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/app"),
      );

      expect(result.quality.commands.test).toBe("bun test:app");
    });
  });

  describe("PERF-3 — merged per-package config result cache", () => {
    test("reuses the merged result: a package config edit is not seen until the cache is cleared", async () => {
      writeFileSync(
        join(tempDir, ".nax", "config.json"),
        JSON.stringify({ quality: { commands: { test: "bun test" } } }),
      );
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
      const packageConfigPath = join(tempDir, ".nax", "mono", "packages", "api", "config.json");
      writeFileSync(packageConfigPath, JSON.stringify({ quality: { commands: { test: "bun test:api-v1" } } }));

      const rootConfigPath = join(tempDir, ".nax", "config.json");
      const first = await loadConfigForWorkdir(rootConfigPath, "packages/api");
      expect(first.quality.commands.test).toBe("bun test:api-v1");

      writeFileSync(packageConfigPath, JSON.stringify({ quality: { commands: { test: "bun test:api-v2" } } }));
      const cached = await loadConfigForWorkdir(rootConfigPath, "packages/api");
      expect(cached.quality.commands.test).toBe("bun test:api-v1");

      _clearPackageConfigCache();
      const fresh = await loadConfigForWorkdir(rootConfigPath, "packages/api");
      expect(fresh.quality.commands.test).toBe("bun test:api-v2");
    });

    test("keys the cache by profile chain: different profiles resolve independently", async () => {
      writeFileSync(
        join(tempDir, ".nax", "config.json"),
        JSON.stringify({ quality: { commands: { test: "root-test" } } }),
      );
      mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
      writeFileSync(
        join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
        JSON.stringify({ routing: { router: { mode: "off" } } }),
      );
      const profilesDir = join(tempDir, ".nax", "profiles");
      mkdirSync(profilesDir, { recursive: true });
      writeFileSync(join(profilesDir, "ci.json"), JSON.stringify({ quality: { commands: { test: "ci-test" } } }));
      writeFileSync(join(profilesDir, "dev.json"), JSON.stringify({ quality: { commands: { test: "dev-test" } } }));

      const rootConfigPath = join(tempDir, ".nax", "config.json");
      const ci = await loadConfigForWorkdir(rootConfigPath, "packages/api", { profile: "ci" });
      expect(ci.quality.commands.test).toBe("ci-test");

      const dev = await loadConfigForWorkdir(rootConfigPath, "packages/api", { profile: "dev" });
      expect(dev.quality.commands.test).toBe("dev-test");
    });
  });

  test("ADR-031: a package config cannot override the root-only safety keys", async () => {
    writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({ execution: { bashApproval: "escalate" } }));
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ execution: { bashApproval: "raw", permissions: { run: { bashApproval: "gated" } } } }),
    );
    const captured: string[] = [];
    resetLogger();
    initLogger({ level: "warn" });
    const removeSink = addSink((entry) => captured.push(entry.message));
    try {
      const cfg = await loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/api");
      expect(cfg.execution.bashApproval).toBe("escalate");
      // Review Focus 5: the per-stage mode in the package's permissions map still applies.
      expect(cfg.execution.permissions?.run?.bashApproval).toBe("gated");
    } finally {
      removeSink();
      resetLogger();
    }
    expect(captured.some((m) => m.includes("execution.bashApproval is root-only"))).toBe(true);
  });

  test("ADR-031: a package profile cannot override a root-only key", async () => {
    writeFileSync(join(tempDir, ".nax", "config.json"), JSON.stringify({ execution: { bashApproval: "escalate" } }));
    mkdirSync(join(tempDir, ".nax", "mono", "packages", "api"), { recursive: true });
    writeFileSync(
      join(tempDir, ".nax", "mono", "packages", "api", "config.json"),
      JSON.stringify({ profile: "loose" }),
    );
    mkdirSync(join(tempDir, "packages", "api", ".nax", "profiles"), { recursive: true });
    writeFileSync(
      join(tempDir, "packages", "api", ".nax", "profiles", "loose.json"),
      JSON.stringify({ execution: { bashApproval: "raw" } }),
    );
    const cfg = await loadConfigForWorkdir(join(tempDir, ".nax", "config.json"), "packages/api");
    expect(cfg.execution.bashApproval).toBe("escalate");
  });
});
