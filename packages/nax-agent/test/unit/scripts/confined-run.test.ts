/**
 * The confined test runner (nax#2523): the policy it builds, the command it
 * wraps, and the spawn/cleanup lifecycle `runConfinedTests` drives.
 *
 * The runner tests drive the `_confinedRunDeps` seam. The CLI's real probe
 * also launches a sandbox, so it runs only outside the confined suite, like
 * the real sandbox integration tests.
 *
 * The CLI is exercised through its imported `main`, which takes the same seam
 * shape — plus one real subprocess run for the two exit codes (`--probe`, and
 * the missing-path usage error) that only the process itself can settle.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_SANDBOX_CONFIG } from "#src/config/schemas-sandbox";
import { isInside, realOrRaw } from "#src/internal/realpath";
import type { AgentSpawnOptions, AgentSpawnResult } from "#src/runtime/index";
import { SRT_MACOS_TMPDIR_PRIVATE_SPELLING } from "#src/sandbox/defaults";
import type { ProbeResult, SandboxBackend, SandboxWrapRequest } from "#src/sandbox/index";
import { createSrtBackend, probeSandbox } from "#src/sandbox/index";
import { cleanupTempDir, isConfinedTestRun, makeTempDir, waitForCondition, withDepsRestore } from "#test/helpers/index";
import {
  _confinedRunDeps,
  CONFINED_TEST_ENV,
  confinedTestCommand,
  confinedTestPolicy,
  DEFAULT_TEST_TIMEOUT_MS,
  probeConfinedSandbox,
  runConfinedTests,
  SANDBOX_UNAVAILABLE_EXIT,
  USAGE_EXIT,
  // biome-ignore lint/style/noRestrictedImports: the confined runner is a script, not part of the package's importable surface; tests reach it by path
} from "../../../scripts/lib/confined-run.ts";
// biome-ignore lint/style/noRestrictedImports: the CLI is a script, not part of the package's importable surface; tests reach it by path
import { main } from "../../../scripts/run-confined-tests.ts";

const PACKAGE_DIR = join(import.meta.dir, "../../..");
const CLI = join(import.meta.dir, "../../../scripts/run-confined-tests.ts");
/** Everything `runConfinedTests` creates hangs off this prefix (the session-tmp parent). */
const RUN_ROOT = /^\/tmp\/nax\/confined-\d+-[a-z0-9]+$/;

// ── the seam ────────────────────────────────────────────────────────────────

interface SeamRecord {
  readonly events: string[];
  readonly calls: SandboxWrapRequest[];
  readonly spawned: { argv: readonly string[]; opts: AgentSpawnOptions }[];
  readonly mkdirPaths: string[];
  readonly rmPaths: string[];
  readonly stdoutChunks: string[];
  readonly stderrChunks: string[];
}

interface SeamOptions {
  readonly probe?: () => Promise<ProbeResult>;
  readonly gitRoot?: (dir: string) => Promise<string | null>;
  /** When given, the child's exit is resolved by the test, never before. */
  readonly exitPromise?: Promise<number>;
  readonly chunks?: readonly string[];
  readonly rmRejects?: boolean;
  readonly spawnThrows?: boolean;
  /** The backend's release path fails, as a broken backend's cleanup does. */
  readonly backendFailures?: { readonly commandFinished?: boolean; readonly reset?: boolean };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function fakeSpawnResult(chunks: readonly string[], exited: Promise<number>): AgentSpawnResult {
  return {
    stdout: streamOf(chunks),
    stderr: streamOf([]),
    exited,
    pid: 4242,
    exitCode: null,
    signalCode: null,
    kill: () => {},
  };
}

/** A backend that records its wrap requests and renders argv the way srt does: `sh -c <command>`. */
function makeFakeBackend(
  events: string[],
  calls: SandboxWrapRequest[],
  failures: { readonly commandFinished?: boolean; readonly reset?: boolean } = {},
): SandboxBackend {
  return {
    name: "srt",
    async isSupportedPlatform() {
      return true;
    },
    async wrap(req: SandboxWrapRequest): Promise<readonly string[]> {
      events.push("wrap");
      calls.push(req);
      return [req.shell, "-c", req.command];
    },
    annotate() {
      return "";
    },
    commandStarted() {
      events.push("commandStarted");
    },
    commandFinished() {
      events.push("commandFinished");
      if (failures.commandFinished === true) throw new Error("the backend could not finish the command");
    },
    async reset() {
      events.push("reset");
      if (failures.reset === true) throw new Error("the backend could not reset");
    },
  };
}

function text(chunk: string | Uint8Array): string {
  return typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
}

/** Point every `_confinedRunDeps` member at a recorder; nothing here touches a real sandbox. */
function installSeam(options: SeamOptions = {}): SeamRecord {
  const record: SeamRecord = {
    events: [],
    calls: [],
    spawned: [],
    mkdirPaths: [],
    rmPaths: [],
    stdoutChunks: [],
    stderrChunks: [],
  };
  const backend = makeFakeBackend(record.events, record.calls, options.backendFailures ?? {});
  const exited = options.exitPromise ?? Promise.resolve(0);
  _confinedRunDeps.backend = () => backend;
  _confinedRunDeps.probe = options.probe ?? ((): Promise<ProbeResult> => Promise.resolve({ available: true }));
  _confinedRunDeps.gitRoot = options.gitRoot ?? ((): Promise<string | null> => Promise.resolve(null));
  _confinedRunDeps.homedir = () => "/nonexistent-nax-confined-home";
  _confinedRunDeps.mkdir = async (path: string) => {
    record.events.push("mkdir");
    record.mkdirPaths.push(path);
  };
  _confinedRunDeps.rm = async (path: string) => {
    record.events.push("rm");
    record.rmPaths.push(path);
    if (options.rmRejects === true) throw new Error("EACCES: the run root could not be removed");
  };
  _confinedRunDeps.spawn = (argv: readonly string[], opts: AgentSpawnOptions): AgentSpawnResult => {
    record.events.push("spawn");
    record.spawned.push({ argv, opts });
    if (options.spawnThrows === true) throw new Error("ENOENT: could not spawn the wrapped command");
    return fakeSpawnResult(options.chunks ?? [], exited);
  };
  _confinedRunDeps.stdout = { write: (chunk) => record.stdoutChunks.push(text(chunk)) };
  _confinedRunDeps.stderr = { write: (chunk) => record.stderrChunks.push(text(chunk)) };
  return record;
}

/** The run root the seam recorded: the session dir's parent. */
function runRootOf(record: SeamRecord): string {
  return (record.mkdirPaths[0] ?? "").replace(/\/s$/, "");
}

// ── confinedTestPolicy ──────────────────────────────────────────────────────

describe("confinedTestPolicy", () => {
  withDepsRestore(_confinedRunDeps);

  test("AC-1: writeRoots include the run temp root", async () => {
    const repoRoot = makeTempDir("nax-confined-repo-");
    const runTmpRoot = makeTempDir("nax-confined-run-");
    const home = makeTempDir("nax-confined-home-");
    try {
      const policy = await confinedTestPolicy({ repoRoot, runTmpRoot, home, platform: "linux" });
      // By name, or covered by the host's temp dir, which holds it here.
      expect(policy.writeRoots.some((folder) => isInside(folder, runTmpRoot))).toBe(true);
    } finally {
      cleanupTempDir(repoRoot);
      cleanupTempDir(runTmpRoot);
      cleanupTempDir(home);
    }
  });

  test("AC-2: a linux policy grants neither shared /tmp spelling, even when os.tmpdir() is /tmp", async () => {
    // The host tmpdir a Linux CI runner reports; granting it would re-grant the
    // whole shared directory the confinement exists to remove.
    _confinedRunDeps.tmpdir = () => "/tmp";
    const repoRoot = makeTempDir("nax-confined-repo-");
    const runTmpRoot = makeTempDir("nax-confined-run-");
    try {
      const policy = await confinedTestPolicy({ repoRoot, runTmpRoot, home: "/nonexistent-home", platform: "linux" });
      expect(policy.writeRoots).not.toContain("/tmp");
      expect(policy.writeRoots).not.toContain("/private/tmp");
      // ...while the run's own root is granted, so the assertion above is not vacuous.
      expect(policy.writeRoots).toContain(realOrRaw(runTmpRoot));
    } finally {
      cleanupTempDir(repoRoot);
      cleanupTempDir(runTmpRoot);
    }
  });

  test("AC-3: denyWrite carries the Claude settings deny a confined session gets", async () => {
    const repoRoot = makeTempDir("nax-confined-repo-");
    try {
      const policy = await confinedTestPolicy({
        repoRoot,
        runTmpRoot: join(repoRoot, "run"),
        home: "/nonexistent-home",
        platform: "linux",
      });
      expect(policy.denyWrite).toContain(realOrRaw(join(repoRoot, ".claude/settings.json")));
    } finally {
      cleanupTempDir(repoRoot);
    }
  });

  test("on darwin it denies srt's forced /tmp/claude instead of granting it", async () => {
    const repoRoot = makeTempDir("nax-confined-repo-");
    try {
      const policy = await confinedTestPolicy({
        repoRoot,
        runTmpRoot: join(repoRoot, "run"),
        home: "/nonexistent-home",
        platform: "darwin",
      });
      expect(policy.denyWrite).toContain(SRT_MACOS_TMPDIR_PRIVATE_SPELLING);
      expect(policy.writeRoots).not.toContain("/tmp/claude");
    } finally {
      cleanupTempDir(repoRoot);
    }
  });
});

// ── confinedTestCommand ─────────────────────────────────────────────────────

describe("confinedTestCommand", () => {
  const command = confinedTestCommand({
    packageDir: "/r/packages/x",
    tmpDir: "/tmp/nax/t/s",
    paths: ["./test/unit/"],
    timeoutMs: 5000,
  });

  test("AC-4: exports TMPDIR/TMP/TEMP and the confined marker first", () => {
    expect(command).toStartWith(
      "export TMPDIR='/tmp/nax/t/s' TMP='/tmp/nax/t/s' TEMP='/tmp/nax/t/s' NAX_TEST_CONFINED=1; ",
    );
  });

  test("AC-5: changes into the package and runs bun test over the paths", () => {
    expect(command.endsWith("cd '/r/packages/x' && bun test './test/unit/' --timeout=5000")).toBe(true);
  });

  test("quotes a path with spaces and a quote as one shell argument", () => {
    const quoted = confinedTestCommand({
      packageDir: "/r/p",
      tmpDir: "/t",
      paths: ["./a b'c/", "./d/"],
      timeoutMs: 10,
    });
    expect(quoted).toContain("bun test './a b'\\''c/' './d/' --timeout=10");
  });
  test("--parallel: a worker count appends --parallel=<n> --no-isolate after the timeout", () => {
    const parallel = confinedTestCommand({
      packageDir: "/r/p",
      tmpDir: "/t",
      paths: ["./test/unit/"],
      timeoutMs: 5000,
      parallel: 4,
    });
    expect(parallel.endsWith("bun test './test/unit/' --timeout=5000 --parallel=4 --no-isolate")).toBe(true);
  });
});

// ── runConfinedTests ────────────────────────────────────────────────────────

describe("runConfinedTests", () => {
  withDepsRestore(_confinedRunDeps);

  let packageDir: string;

  beforeEach(() => {
    packageDir = makeTempDir("nax-confined-pkg-");
  });

  afterEach(() => {
    cleanupTempDir(packageDir);
  });

  const unavailable = (): Promise<ProbeResult> => Promise.resolve({ available: false, reason: "no bwrap" });

  test("AC-7 / AC-8 / AC-9: an unavailable sandbox exits 3, spawns nothing and says why", async () => {
    const record = installSeam({ probe: unavailable });
    const code = await runConfinedTests({ packageDir, paths: ["./test/unit/"] });

    expect(code).toBe(SANDBOX_UNAVAILABLE_EXIT);
    expect(record.spawned.length).toBe(0);
    expect(record.stderrChunks.join("")).toBe("sandbox unavailable: no bwrap\n");
  });

  test("releases the probed backend when the sandbox is unavailable (#2863)", async () => {
    // On Linux, srt's network bridge processes keep the CLI alive until reset
    // releases them: without it the run hangs instead of exiting 3.
    const record = installSeam({ probe: unavailable });
    expect(await runConfinedTests({ packageDir, paths: ["./test/unit/"] })).toBe(SANDBOX_UNAVAILABLE_EXIT);
    expect(record.events).toEqual(["reset"]);
  });

  test("releases the probed backend when probing rejects (#2863)", async () => {
    const record = installSeam({
      probe: async () => {
        throw new Error("probe failed");
      },
    });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow("probe failed");
    expect(record.events).toEqual(["reset"]);
  });

  test("still says why the sandbox is unavailable when the reset fails (#2863)", async () => {
    const record = installSeam({ probe: unavailable, backendFailures: { reset: true } });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow(
      "the backend could not reset",
    );
    expect(record.stderrChunks.join("")).toBe("sandbox unavailable: no bwrap\n");
  });

  test("releases the probed backend when resolving the git root fails (#2863)", async () => {
    const record = installSeam({
      gitRoot: async () => {
        throw new Error("git failed");
      },
    });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow("git failed");
    expect(record.spawned.length).toBe(0);
    expect(record.events).toEqual(["reset"]);
  });

  test("AC-10: the wrapped run's own exit code is returned", async () => {
    const record = installSeam({ exitPromise: Promise.resolve(1) });
    expect(await runConfinedTests({ packageDir, paths: ["./test/unit/"] })).toBe(1);
    expect(record.spawned.length).toBe(1);
  });

  test("AC-11: every stdout chunk reaches the sink", async () => {
    const record = installSeam({ chunks: ["first\n", "second\n"] });
    await runConfinedTests({ packageDir, paths: ["./test/unit/"] });
    expect(record.stdoutChunks).toEqual(["first\n", "second\n"]);
  });

  test("AC-12: spawns exactly the argv the backend rendered, for the confined command string", async () => {
    const record = installSeam();
    await runConfinedTests({ packageDir, paths: ["./test/unit/"] });

    const tmpDir = record.mkdirPaths[0] ?? "";
    const request = record.calls[0];
    expect(runRootOf(record)).toMatch(RUN_ROOT);
    expect(request?.command).toBe(
      confinedTestCommand({ packageDir, tmpDir, paths: ["./test/unit/"], timeoutMs: DEFAULT_TEST_TIMEOUT_MS }),
    );
    expect(request?.cwd).toBe(packageDir);
    expect(record.spawned[0]?.argv).toEqual(["/bin/sh", "-c", request?.command ?? ""]);
    expect(record.spawned[0]?.opts).toMatchObject({
      cwd: packageDir,
      stdin: "inherit",
      stdout: "pipe",
      stderr: "inherit",
    });
  });

  test("--parallel: the worker count reaches the confined command", async () => {
    const record = installSeam();
    await runConfinedTests({ packageDir, paths: ["./test/unit/"], parallel: 4 });
    expect(record.calls[0]?.command).toEndWith("--parallel=4 --no-isolate");
  });

  test("AC-13: creates the session temp dir before the backend wraps the command", async () => {
    const record = installSeam();
    await runConfinedTests({ packageDir, paths: ["./test/unit/"] });

    expect(record.mkdirPaths).toEqual([`${runRootOf(record)}/s`]);
    expect(record.events.indexOf("mkdir")).toBeLessThan(record.events.indexOf("wrap"));
  });

  test("AC-14: removes the run root only after the run's non-zero exit", async () => {
    const exit = deferred<number>();
    const record = installSeam({ exitPromise: exit.promise });
    const started = runConfinedTests({ packageDir, paths: ["./test/unit/"] });

    await waitForCondition(() => record.events.includes("spawn"));
    expect(record.events).not.toContain("rm");

    exit.resolve(1);
    expect(await started).toBe(1);
    expect(record.rmPaths).toEqual([runRootOf(record)]);
  });

  test("AC-15: the run's exit code survives a failing run-root removal", async () => {
    const record = installSeam({ exitPromise: Promise.resolve(7), rmRejects: true });
    expect(await runConfinedTests({ packageDir, paths: ["./test/unit/"] })).toBe(7);
    expect(record.rmPaths.length).toBe(1);
  });

  test("AC-16: releases the backend (commandFinished, then reset) after the exit, then removes the root", async () => {
    const record = installSeam({ exitPromise: Promise.resolve(1) });
    await runConfinedTests({ packageDir, paths: ["./test/unit/"] });
    expect(record.events).toEqual(["mkdir", "wrap", "spawn", "commandStarted", "commandFinished", "reset", "rm"]);
  });

  test("AC-17: outside a git work tree the policy is built on packageDir", async () => {
    const record = installSeam();
    await runConfinedTests({ packageDir, paths: ["./test/unit/"] });
    expect(record.calls[0]?.policy.writeRoots[0]).toBe(realOrRaw(packageDir));
  });

  test("AC-17: inside a work tree the policy is built on the git root", async () => {
    const repoRoot = makeTempDir("nax-confined-repo-");
    const record = installSeam({ gitRoot: async () => repoRoot });
    try {
      await runConfinedTests({ packageDir, paths: ["./test/unit/"] });
      expect(record.calls[0]?.policy.writeRoots[0]).toBe(realOrRaw(repoRoot));
    } finally {
      cleanupTempDir(repoRoot);
    }
  });

  test("a failing spawn still releases the backend and removes the run root", async () => {
    const record = installSeam({ spawnThrows: true });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow(/could not spawn/);
    expect(record.events).toContain("commandFinished");
    expect(record.events).toContain("reset");
    expect(record.rmPaths).toEqual([runRootOf(record)]);
  });

  // F3: cleanup is nested, so a backend whose release path fails cannot leave
  // the run's temp root — the one thing this runner owns — behind.
  test("removes the run root even when the backend's reset rejects", async () => {
    const record = installSeam({ backendFailures: { reset: true } });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow(/could not reset/);
    expect(record.rmPaths).toEqual([runRootOf(record)]);
    expect(record.events.indexOf("reset")).toBeLessThan(record.events.indexOf("rm"));
  });

  test("removes the run root even when commandFinished throws", async () => {
    const record = installSeam({ backendFailures: { commandFinished: true } });
    await expect(runConfinedTests({ packageDir, paths: ["./test/unit/"] })).rejects.toThrow(/could not finish/);
    expect(record.rmPaths).toEqual([runRootOf(record)]);
  });
});

// ── isConfinedTestRun ───────────────────────────────────────────────────────

describe("probeConfinedSandbox lifecycle", () => {
  withDepsRestore(_confinedRunDeps);

  test("releases the standalone probe's backend before returning its result", async () => {
    const record = installSeam();
    expect(await probeConfinedSandbox()).toEqual({ available: true });
    expect(record.events).toEqual(["reset"]);
  });

  test("releases the standalone probe's backend when probing rejects", async () => {
    const record = installSeam({
      probe: async () => {
        throw new Error("probe failed");
      },
    });
    await expect(probeConfinedSandbox()).rejects.toThrow("probe failed");
    expect(record.events).toEqual(["reset"]);
  });

  test("releases the standalone probe's backend when the sandbox is unavailable", async () => {
    const result: ProbeResult = { available: false, reason: "no bwrap" };
    const record = installSeam({ probe: async () => result });
    expect(await probeConfinedSandbox()).toEqual(result);
    expect(record.events).toEqual(["reset"]);
  });
});

describe("isConfinedTestRun", () => {
  const saved = process.env[CONFINED_TEST_ENV];
  const sandboxed = process.env.NAX_SANDBOXED;
  beforeEach(() => {
    delete process.env[CONFINED_TEST_ENV];
    delete process.env.NAX_SANDBOXED;
  });

  afterEach(() => {
    if (sandboxed === undefined) delete process.env.NAX_SANDBOXED;
    else process.env.NAX_SANDBOXED = sandboxed;
    if (saved === undefined) delete process.env[CONFINED_TEST_ENV];
    else process.env[CONFINED_TEST_ENV] = saved;
  });

  test("marker AC-10: sandbox marker alone is confined", () => {
    process.env.NAX_SANDBOXED = "1";
    expect(isConfinedTestRun()).toBe(true);
  });

  test("marker AC-13: sandbox marker true is not confined", () => {
    process.env.NAX_SANDBOXED = "true";
    expect(isConfinedTestRun()).toBe(false);
  });

  test("AC-18: true when NAX_TEST_CONFINED is '1'", () => {
    process.env[CONFINED_TEST_ENV] = "1";
    expect(isConfinedTestRun()).toBe(true);
  });

  test("false when it is unset or holds anything else", () => {
    delete process.env[CONFINED_TEST_ENV];
    expect(isConfinedTestRun()).toBe(false);
    process.env[CONFINED_TEST_ENV] = "true";
    expect(isConfinedTestRun()).toBe(false);
  });
});

// ── the fixtures ───────────────────────────────────────────────────────────

describe("confined fixtures", () => {
  const LITERAL_TMP = "./test/fixtures/confined/writes-literal-tmp.fixture.ts";
  const TMPDIR = "./test/fixtures/confined/writes-tmpdir.fixture.ts";

  /** Run one fixture under `bun test` with a chosen marker value, keeping the rest of the env. */
  function runFixture(fixture: string, marker: string | undefined): { code: number; stdout: string; stderr: string } {
    const env = { ...process.env };
    delete env[CONFINED_TEST_ENV];
    delete env.NAX_SANDBOXED;
    if (marker !== undefined) env[CONFINED_TEST_ENV] = marker;
    const proc = Bun.spawnSync(["bun", "test", fixture], { cwd: PACKAGE_DIR, stdout: "pipe", stderr: "pipe", env });
    return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  // F1: a gate that runs a changed test file, or a bare `bun test`, collects an
  // explicit path whatever its suffix. The literal-`/tmp` fixture is built to
  // FAIL under confinement, so an unguarded run of it records that designed
  // failure as a failing test.
  test("without the confined marker both fixtures skip", () => {
    for (const fixture of [LITERAL_TMP, TMPDIR]) {
      const { code, stderr } = runFixture(fixture, undefined);
      expect(code, `${fixture}: ${stderr}`).toBe(0);
      expect(stderr).toContain("1 skip");
    }
  }, 30_000);

  test("with the marker the $TMPDIR fixture runs rather than skipping", () => {
    const { code, stderr } = runFixture(TMPDIR, "1");
    expect(code, stderr).toBe(0);
    expect(stderr).toContain("1 pass");
  }, 30_000);

  // F2: the runner pipes the child's stdout and INHERITS its stderr (spec:
  // `stderr: "inherit"`, so results reach the CI log), and `bun test` writes
  // only its version banner to stdout. An integration assertion on the runner's
  // captured output therefore can never see a test's name or its failure — it
  // must assert the exit code.
  test("a child bun test puts its banner on stdout and its result on stderr", () => {
    const { stdout, stderr } = runFixture(LITERAL_TMP, undefined);
    expect(stdout).toContain("bun test v");
    expect(stdout).not.toContain("skip");
    expect(stderr).toContain("1 skip");
  }, 30_000);
});

// ── the CLI ────────────────────────────────────────────────────────────────

describe("run-confined-tests CLI", () => {
  const seen: { packageDir: string; paths: readonly string[]; timeoutMs?: number; parallel?: number }[] = [];

  beforeEach(() => {
    seen.length = 0;
  });

  function recordRun(): { run: typeof runConfinedTests } {
    return {
      run: async (input) => {
        seen.push(input);
        return 0;
      },
    };
  }

  test("AC-6: --timeout reaches runConfinedTests, and the default is 60000", async () => {
    const deps = recordRun();
    expect(await main(["--timeout=5000", "./test/unit/"], deps)).toBe(0);
    expect(await main(["./test/unit/"], deps)).toBe(0);

    expect(seen.map((input) => input.timeoutMs)).toEqual([5000, DEFAULT_TEST_TIMEOUT_MS]);
    expect(seen[0]?.paths).toEqual(["./test/unit/"]);
  });

  test("--parallel=<n> reaches runConfinedTests; absent, the run stays serial", async () => {
    const deps = recordRun();
    expect(await main(["--parallel=4", "./test/unit/"], deps)).toBe(0);
    expect(await main(["./test/unit/"], deps)).toBe(0);
    expect(seen.map((input) => input.parallel)).toEqual([4, undefined]);
  });

  test.each(["--parallel=0", "--parallel=-1", "--parallel=x", "--parallel="])(
    "%s is a usage error, not a run",
    async (flag) => {
      const deps = { ...recordRun(), stderr: () => {} };
      expect(await main([flag, "./test/unit/"], deps)).toBe(USAGE_EXIT);
      expect(seen).toEqual([]);
    },
  );

  test("AC-6: --package=<dir> resolves against the working directory", async () => {
    expect(await main(["--package=.", "./test/unit/"], recordRun())).toBe(0);
    expect(seen[0]?.packageDir).toBe(process.cwd());
  });

  test("AC-19: no test path exits 2 with usage on stderr, before any probe", async () => {
    let probed = false;
    const stderrChunks: string[] = [];
    const code = await main([], {
      probe: async () => {
        probed = true;
        return { available: true };
      },
      stderr: (chunk) => stderrChunks.push(chunk),
    });

    expect(code).toBe(USAGE_EXIT);
    expect(stderrChunks.join("")).toStartWith("usage: run-confined-tests");
    expect(probed).toBe(false);
  });

  test("AC-19: the real process exits 2 and prints usage", () => {
    const proc = Bun.spawnSync(["bun", "run", CLI], { cwd: PACKAGE_DIR, stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(USAGE_EXIT);
    expect(proc.stderr.toString()).toStartWith("usage: run-confined-tests");
  });

  test("AC-20: --probe exits 0 when available and 3 with the reason when not", async () => {
    const stderrChunks: string[] = [];
    expect(await main(["--probe"], { probe: async () => ({ available: true }), stderr: () => {} })).toBe(0);
    const code = await main(["--probe"], {
      probe: async () => ({ available: false, reason: "no bwrap" }),
      stderr: (chunk) => stderrChunks.push(chunk),
    });
    expect(code).toBe(SANDBOX_UNAVAILABLE_EXIT);
    expect(stderrChunks.join("")).toBe("sandbox unavailable: no bwrap\n");
  });

  // A confined run withholds nested sandbox creation (Linux namespaces and
  // macOS Seatbelt). Keep the real host probe outside that outer sandbox;
  // the seam-based exit-code contract above still runs confined.
  test.skipIf(isConfinedTestRun())(
    "AC-20: the real --probe agrees with this host's sandbox",
    async () => {
      const backend = createSrtBackend(DEFAULT_SANDBOX_CONFIG.network);
      let available: boolean;
      try {
        available = (await probeSandbox(backend)).available;
      } finally {
        await backend.reset();
      }
      const proc = Bun.spawnSync(["bun", "run", CLI, "--probe"], {
        cwd: PACKAGE_DIR,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(available ? 0 : SANDBOX_UNAVAILABLE_EXIT);
      if (!available) expect(proc.stderr.toString()).toStartWith("sandbox unavailable: ");
    },
    30_000,
  );
});
