/**
 * Project-local config layer: `<repo>/.nax/config.local.json` merges over
 * `.nax/config.json` and under the profile chain and CLI overrides.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { _clearRootConfigCache, loadConfig, loadConfigForWorkdir } from "@/config/loader";
import { _clearPackageConfigCache } from "@/config/package-config-cache";
import { PROJECT_LOCAL_CONFIG_FILE } from "@/config/paths";
import { addSink, initLogger, resetLogger } from "@/logger";

describe("loadConfig — project local layer (.nax/config.local.json)", () => {
  let dir: string;
  const extraDirs: string[] = [];
  let originalGlobalDir: string | undefined;
  let originalProfile: string | undefined;
  let originalCmd: string | undefined;
  let originalUnset: string | undefined;

  beforeEach(() => {
    dir = makeTempDir("nax-loader-project-local-");
    mkdirSync(join(dir, ".nax"), { recursive: true });
    originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    originalProfile = process.env.NAX_PROFILE;
    process.env.NAX_GLOBAL_CONFIG_DIR = join(dir, ".global-nax");
    originalCmd = process.env.NAX_TEST_LOCAL_CMD;
    originalUnset = process.env.NAX_TEST_LOCAL_UNSET;
    delete process.env.NAX_PROFILE;
    delete process.env.NAX_TEST_LOCAL_CMD;
    delete process.env.NAX_TEST_LOCAL_UNSET;
    _clearRootConfigCache();
    _clearPackageConfigCache();
  });

  afterEach(() => {
    cleanupTempDir(dir);
    for (const d of extraDirs.splice(0)) cleanupTempDir(d);
    if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
    if (originalProfile === undefined) delete process.env.NAX_PROFILE;
    else process.env.NAX_PROFILE = originalProfile;
    if (originalCmd === undefined) delete process.env.NAX_TEST_LOCAL_CMD;
    else process.env.NAX_TEST_LOCAL_CMD = originalCmd;
    if (originalUnset === undefined) delete process.env.NAX_TEST_LOCAL_UNSET;
    else process.env.NAX_TEST_LOCAL_UNSET = originalUnset;
    _clearRootConfigCache();
    _clearPackageConfigCache();
  });

  const writeJson = (rel: string, data: unknown) => Bun.write(join(dir, rel), JSON.stringify(data));
  const writeProject = (data: unknown) => writeJson(".nax/config.json", data);
  const writeLocal = (data: unknown) => writeJson(".nax/config.local.json", data);

  async function capture(load: () => Promise<unknown>): Promise<string[]> {
    const captured: string[] = [];
    resetLogger();
    initLogger({ level: "warn" });
    const remove = addSink((entry) => captured.push(entry.message));
    try {
      await load();
    } finally {
      remove();
      resetLogger();
    }
    return captured;
  }

  async function errorOf(load: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
    try {
      await load();
    } catch (err) {
      return err as { code?: string; message: string };
    }
    throw new Error("expected load to throw");
  }

  test("AC-1: PROJECT_LOCAL_CONFIG_FILE is config.local.json", () => {
    expect(PROJECT_LOCAL_CONFIG_FILE).toBe("config.local.json");
  });

  test("AC-2: local file wins over project config", async () => {
    await writeProject({ execution: { costLimit: 10 } });
    await writeLocal({ execution: { costLimit: 25 } });
    expect((await loadConfig(dir)).execution.costLimit).toBe(25);
  });

  test("AC-3: keys the local file does not set are kept", async () => {
    await writeProject({ execution: { costLimit: 10 }, tdd: { strategy: "auto" } });
    await writeLocal({ execution: { costLimit: 25 } });
    expect((await loadConfig(dir)).tdd.strategy).toBe("auto");
  });

  test("AC-4/AC-5: null deletes command/args and url is set on an MCP server", async () => {
    await writeProject({ mcp: { servers: { docs: { command: "npx", args: ["docs-mcp"] } } } });
    await writeLocal({ mcp: { servers: { docs: { command: null, args: null, url: "http://127.0.0.1:7419/mcp" } } } });
    const config = await loadConfig(dir);
    const docs = config.mcp?.servers?.docs;
    expect(docs).toBeDefined();
    if (!docs) return;
    expect(docs.url).toBe("http://127.0.0.1:7419/mcp");
    expect(docs).not.toHaveProperty("command");
  });

  test("AC-6: local wins over global when project sets no execution key", async () => {
    await writeJson(".global-nax/config.json", { execution: { costLimit: 10 } });
    await writeProject({});
    await writeLocal({ execution: { costLimit: 25 } });
    expect((await loadConfig(dir)).execution.costLimit).toBe(25);
  });

  test("AC-7: a profile overlay wins over the local file", async () => {
    await writeProject({});
    await writeLocal({ execution: { costLimit: 25 } });
    await writeJson(".nax/profiles/p.json", { execution: { costLimit: 40 } });
    expect((await loadConfig(dir, { profile: "p" })).execution.costLimit).toBe(40);
  });

  test("AC-8: CLI overrides win over the local file", async () => {
    await writeProject({});
    await writeLocal({ execution: { costLimit: 25 } });
    expect((await loadConfig(dir, { execution: { costLimit: 50 } })).execution.costLimit).toBe(50);
  });

  test("AC-9/AC-10: auth block is rejected naming project local config", async () => {
    await writeProject({});
    await writeLocal({ auth: { exec: { command: "x" } } });
    const err = await errorOf(() => loadConfig(dir));
    expect(err.code).toBe("AUTH_CONFIG_NOT_GLOBAL");
    expect(err.message).toContain("project local config");
  });

  test("AC-11: trust block is rejected", async () => {
    await writeProject({});
    await writeLocal({ trust: { projects: {} } });
    expect((await errorOf(() => loadConfig(dir))).code).toBe("TRUST_CONFIG_NOT_GLOBAL");
  });

  test("AC-12: memory.koda.url is rejected", async () => {
    await writeProject({});
    await writeLocal({ memory: { koda: { url: "http://x" } } });
    expect((await errorOf(() => loadConfig(dir))).code).toBe("MEMORY_KODA_CONFIG_NOT_GLOBAL");
  });

  test("AC-13: execution.mode pipeline is rejected naming project local config", async () => {
    await writeProject({});
    await writeLocal({ execution: { mode: "pipeline" } });
    expect((await errorOf(() => loadConfig(dir))).message).toContain("project local config");
  });

  test("AC-14: invalid JSON throws JSON_FILE_PARSE_FAILED", async () => {
    await writeProject({});
    await Bun.write(join(dir, ".nax", "config.local.json"), "{ not json");
    expect((await errorOf(() => loadConfig(dir))).code).toBe("JSON_FILE_PARSE_FAILED");
  });

  test("AC-15: environment variables are resolved", async () => {
    process.env.NAX_TEST_LOCAL_CMD = "bun run test:local";
    await writeProject({});
    await writeLocal({ quality: { commands: { test: "$NAX_TEST_LOCAL_CMD" } } });
    expect((await loadConfig(dir)).quality.commands.test).toBe("bun run test:local");
  });

  test("AC-16/AC-24: an unset variable stays literal and warns naming project local config", async () => {
    await writeProject({});
    await writeLocal({ quality: { commands: { test: "$NAX_TEST_LOCAL_UNSET" } } });
    let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
    const warnings = await capture(async () => {
      config = await loadConfig(dir);
    });
    expect(config?.quality.commands.test).toBe("$NAX_TEST_LOCAL_UNSET");
    expect(warnings.some((m) => m.includes("project local config"))).toBe(true);
  });

  test("AC-17: compat shims run and a removed key is dropped with one warning", async () => {
    await writeProject({});
    await writeLocal({ routing: { strategy: "manual" }, tdd: { strategy: "tdd-simple" } });
    let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
    const warnings = await capture(async () => {
      config = await loadConfig(dir);
    });
    expect(config?.tdd.strategy).toBe("simple");
    expect(warnings.filter((m) => m.includes('"routing.strategy" has been removed'))).toHaveLength(1);
  });

  test("AC-18: SEC-2 warning names project local and the key; precedence unchanged", async () => {
    await writeJson(".global-nax/config.json", { execution: { permissionProfile: "safe" } });
    await writeProject({});
    await writeLocal({ execution: { permissionProfile: "unrestricted" } });
    let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
    const warnings = await capture(async () => {
      config = await loadConfig(dir);
    });
    expect(warnings.some((m) => m.includes("project local") && m.includes("execution.permissionProfile"))).toBe(true);
    expect(config?.execution.permissionProfile).toBe("unrestricted");
  });

  test("AC-19: no security-sensitive warning when the local file does not set such a key", async () => {
    await writeJson(".global-nax/config.json", { execution: { permissionProfile: "safe" } });
    await writeProject({});
    await writeLocal({ execution: { costLimit: 25 } });
    const warnings = await capture(() => loadConfig(dir));
    expect(warnings.some((m) => m.includes("security-sensitive"))).toBe(false);
  });

  test("AC-20: no config.json anywhere — local file ignored (project root form)", async () => {
    await writeLocal({ execution: { costLimit: 25 } });
    const empty = makeTempDir("nax-loader-project-local-empty-");
    extraDirs.push(empty);
    const defaults = await loadConfig(empty);
    expect((await loadConfig(dir)).execution.costLimit).toBe(defaults.execution.costLimit);
  });

  test("AC-21: no config.json — local file ignored (.nax dir form)", async () => {
    await writeLocal({ execution: { costLimit: 25 } });
    const empty = makeTempDir("nax-loader-project-local-empty2-");
    extraDirs.push(empty);
    const defaults = await loadConfig(empty);
    expect((await loadConfig(join(dir, ".nax"))).execution.costLimit).toBe(defaults.execution.costLimit);
  });

  test("AC-22: a per-package override wins over the local file", async () => {
    await writeProject({ execution: { costLimit: 10 } });
    await writeLocal({ execution: { costLimit: 25 } });
    await writeJson(".nax/mono/packages/api/config.json", { execution: { costLimit: 60 } });
    const config = await loadConfigForWorkdir(join(dir, ".nax", "config.json"), "packages/api");
    expect(config.execution.costLimit).toBe(60);
  });

  test("AC-23: with no package override the local value is used", async () => {
    await writeProject({ execution: { costLimit: 10 } });
    await writeLocal({ execution: { costLimit: 25 } });
    const config = await loadConfigForWorkdir(join(dir, ".nax", "config.json"), "packages/api");
    expect(config.execution.costLimit).toBe(25);
  });
});
