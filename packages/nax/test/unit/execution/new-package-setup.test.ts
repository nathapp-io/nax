/**
 * Tests for new-package setup — runs quality.commands.setup once per
 * newly-created package, before its first verify gate. Existing packages and
 * un-marked dirs are never set up.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realOrRaw } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeSpawn, makeTempDir, type SpawnStub, useUntrustedRegistry } from "@test/helpers";
import { _newPackageSetupDeps, markNewPackageDirs, maybeRunNewPackageSetup } from "@/execution";

function spawnOk(exitCode = 0, capture?: { argv?: string[]; cwd?: string }): SpawnStub {
  return makeSpawn(({ cmd, opts }) => {
    if (capture) {
      capture.argv = cmd;
      capture.cwd = String(opts.cwd);
    }
    return { stdout: "", stderr: exitCode === 0 ? "" : "boom", exitCode };
  });
}

const originalSpawn = _newPackageSetupDeps.spawn;

describe("maybeRunNewPackageSetup", () => {
  afterEach(() => {
    _newPackageSetupDeps.spawn = originalSpawn;
  });

  test("runs the setup command in the package dir for a newly-created package", async () => {
    const capture: { argv?: string[]; cwd?: string } = {};
    const stub = spawnOk(0, capture);
    _newPackageSetupDeps.spawn = stub.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);

    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: "uv sync",
    });

    expect(capture.argv).toEqual(["uv", "sync"]);
    expect(capture.cwd).toBe("/repo/packages/portfolio");
  });

  test("runs at most once per package even across multiple gates", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);

    const opts = {
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: "uv sync",
    };
    await maybeRunNewPackageSetup(opts);
    await maybeRunNewPackageSetup(opts);

    expect(spawnMock.calls).toHaveLength(1);
  });

  test("runs every setup list entry without shell chaining", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);

    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: ["uv sync", "python -m compileall ."],
    });

    expect(spawnMock.calls.map((call) => call.cmd)).toEqual([
      ["uv", "sync"],
      ["python", "-m", "compileall", "."],
    ]);
  });

  test("does nothing for a package that was not created this run", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    // No markNewPackageDirs for this package.

    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/core",
      setupCommand: "uv sync",
    });

    expect(spawnMock.calls).toHaveLength(0);
  });

  test("does nothing when no setup command is configured", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);

    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: undefined,
    });

    expect(spawnMock.calls).toHaveLength(0);
  });

  test("normalizes paths so trailing-slash variants match the registry", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio/"]);

    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: "uv sync",
    });

    expect(spawnMock.calls).toHaveLength(1);
  });

  test("swallows a failing setup command (verify gate surfaces the impact)", async () => {
    _newPackageSetupDeps.spawn = spawnOk(1).spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);

    await expect(
      maybeRunNewPackageSetup({
        runtime,
        storyId: "US-001",
        packageDir: "/repo/packages/portfolio",
        setupCommand: "uv sync",
      }),
    ).resolves.toBeUndefined();
  });

  test("no-op when runtime is undefined", async () => {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;

    await maybeRunNewPackageSetup({
      runtime: undefined,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: "uv sync",
    });

    expect(spawnMock.calls).toHaveLength(0);
  });
});

describe("maybeRunNewPackageSetup: environment", () => {
  const NAMES = ["EXAMPLE_TOKEN", "EXAMPLE_KEPT", "NPM_TOKEN", "GITHUB_TOKEN"] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);
  beforeEach(() => {
    for (const name of NAMES) process.env[name] = "dummy";
  });
  afterEach(() => {
    _newPackageSetupDeps.spawn = originalSpawn;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** The `NAMES` the setup command was given, under one strip configuration. */
  async function visibleNames(quality?: { stripEnvVars: string[]; extraStripEnvVars: string[] }): Promise<string[]> {
    const spawnMock = spawnOk(0);
    _newPackageSetupDeps.spawn = spawnMock.spawn;
    const runtime = {};
    markNewPackageDirs(runtime, ["/repo/packages/portfolio"]);
    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: "/repo/packages/portfolio",
      setupCommand: "bun install",
      quality,
    });
    const env = spawnMock.lastEnv();
    expect(env.PATH).toBe(process.env.PATH);
    return NAMES.filter((name) => env[name] !== undefined);
  }

  test("removes the listed names and keeps a registry token the install may need", async () => {
    expect(await visibleNames({ stripEnvVars: ["EXAMPLE_TOKEN", "NPM_TOKEN"], extraStripEnvVars: [] })).toEqual([
      "EXAMPLE_KEPT",
      "NPM_TOKEN",
      "GITHUB_TOKEN",
    ]);
  });

  test("removes a registry token named in extraStripEnvVars", async () => {
    expect(
      await visibleNames({ stripEnvVars: ["EXAMPLE_TOKEN", "NPM_TOKEN"], extraStripEnvVars: ["NPM_TOKEN"] }),
    ).toEqual(["EXAMPLE_KEPT", "GITHUB_TOKEN"]);
  });

  test("without a quality config it uses the default list", async () => {
    expect(await visibleNames()).toEqual(["EXAMPLE_TOKEN", "EXAMPLE_KEPT", "NPM_TOKEN"]);
  });
});

describe("maybeRunNewPackageSetup — US-006 trust backstop", () => {
  useUntrustedRegistry();
  let project: string;
  const originalSpawn = _newPackageSetupDeps.spawn;
  afterEach(() => {
    _newPackageSetupDeps.spawn = originalSpawn;
    cleanupTempDir(project);
  });

  test("US-006 AC9: rejects setup for an untrusted newly-created package", async () => {
    project = realOrRaw(makeTempDir("package-setup-untrusted-"));
    const packageDir = `${project}/pkg`;
    const runtime = {};
    markNewPackageDirs(runtime, [packageDir]);
    await expect(
      maybeRunNewPackageSetup({ runtime, storyId: "US-001", packageDir, setupCommand: "echo hi" }),
    ).rejects.toMatchObject({
      code: "PROJECT_UNTRUSTED",
      context: { surface: "package-setup" },
    });
  });

  test("US-006 AC10: does not spawn setup for an untrusted package", async () => {
    project = realOrRaw(makeTempDir("package-setup-untrusted-"));
    const packageDir = `${project}/pkg`;
    const runtime = {};
    markNewPackageDirs(runtime, [packageDir]);
    const spawn = makeSpawn();
    _newPackageSetupDeps.spawn = spawn.spawn;
    await maybeRunNewPackageSetup({ runtime, storyId: "US-001", packageDir, setupCommand: "echo hi" }).catch(
      () => undefined,
    );
    expect(spawn.calls).toHaveLength(0);
  });
});
