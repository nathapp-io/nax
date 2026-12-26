import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import { _argvExecDeps, runArgv } from "#src/internal/argv-exec";
import {
  cleanupTempDir,
  makeFakeClock,
  makeSpawn,
  makeTempDir,
  waitForCondition,
  waitForFile,
  withDepsRestore,
  withTimeout,
} from "#test/helpers/index";

describe("runArgv deadline release and output tee", () => {
  withDepsRestore(_argvExecDeps);

  function controlledRun() {
    const clock = makeFakeClock();
    _argvExecDeps.setTimeout = clock.setTimeout;
    _argvExecDeps.clearTimeout = (id) => {
      if (typeof id === "number") clock.clearTimeout(id);
    };
    const exit = Promise.withResolvers<number>();
    const spawn: typeof _argvExecDeps.spawn = makeSpawn().spawn;
    const proc = Object.assign(spawn(["fake"], { stdout: "pipe", stderr: "pipe" }), { exited: exit.promise });
    _argvExecDeps.spawn = () => proc;
    const kill = mock((_pid: number, signal: NodeJS.Signals | number) => {
      if (signal === 0) return false;
      exit.resolve(137);
      return true;
    });
    _argvExecDeps.killProcessGroup = kill;
    return { clock, exit, kill };
  }

  test("AC-1/2: releasing before 1000ms prevents kill and timedOut", async () => {
    const { clock, exit, kill } = controlledRun();
    const release = new AbortController();
    const options = { argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000, releaseDeadline: release.signal };
    const result = runArgv(options);
    await clock.advance(999);
    release.abort();
    await clock.advance(1);
    exit.resolve(0);
    const settled = await result;
    expect(kill.mock.calls.map((call) => call[1])).toEqual([0]);
    expect(settled.timedOut).toBe(false);
    expect(settled.aborted).toBe(false);
    expect(clock.pending()).toBe(0);
  });

  test("AC-2: a released command finishing after its deadline is not timed out", async () => {
    const { clock, exit } = controlledRun();
    const release = new AbortController();
    const options = { argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000, releaseDeadline: release.signal };
    const result = runArgv(options);
    await clock.advance(500);
    release.abort();
    await clock.advance(1000);
    exit.resolve(0);
    expect((await result).timedOut).toBe(false);
  });

  test("AC-3: already released never arms the deadline", async () => {
    const { clock, exit } = controlledRun();
    const setTimer = mock(clock.setTimeout);
    _argvExecDeps.setTimeout = setTimer;
    const release = new AbortController();
    release.abort();
    const options = { argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000, releaseDeadline: release.signal };
    const result = runArgv(options);
    exit.resolve(0);
    expect((await result).timedOut).toBe(false);
    expect(setTimer.mock.calls.map((call) => call[1])).not.toContain(1000);
    expect(clock.pending()).toBe(0);
  });

  test("AC-4: a never-released signal loses its registered listener on settle", async () => {
    const { exit, clock } = controlledRun();
    const release = new AbortController();
    const add = spyOn(release.signal, "addEventListener");
    const remove = spyOn(release.signal, "removeEventListener");
    try {
      const options = { argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000, releaseDeadline: release.signal };
      const result = runArgv(options);
      exit.resolve(0);
      await result;
      expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
      expect(clock.pending()).toBe(0);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  test.each([
    ["stdout", "a"],
    ["stderr", "b"],
  ] as const)("AC-5/6: observes %s bytes before capture", async (stream, text) => {
    const onOutput = mock((_stream: "stdout" | "stderr", _chunk: Uint8Array) => {});
    const options = {
      argv: ["sh", "-c", stream === "stdout" ? "printf a" : "printf b >&2"],
      cwd: process.cwd(),
      timeoutMs: 5000,
      onOutput,
    };
    const result = await runArgv(options);
    expect(onOutput).toHaveBeenCalledWith(stream, new TextEncoder().encode(text));
    expect(result[stream]).toBe(text);
  });

  test("F1: observer mutations cannot alter stdout or stderr capture", async () => {
    _argvExecDeps.spawn = makeSpawn(() => ({ pid: 0, stdout: "original stdout", stderr: "original stderr" })).spawn;
    const onOutput = mock((_stream: "stdout" | "stderr", chunk: Uint8Array) => {
      chunk.fill(120);
    });
    const result = await runArgv({
      argv: ["fake"],
      cwd: process.cwd(),
      timeoutMs: 1000,
      onOutput,
    });
    expect(onOutput).toHaveBeenCalledTimes(2);
    expect(result.stdout).toBe("original stdout");
    expect(result.stderr).toBe("original stderr");
  });

  test("AC-7: every throwing observer call leaves full stdout intact", async () => {
    const spawn: typeof _argvExecDeps.spawn = makeSpawn().spawn;
    const proc = spawn(["fake"], { stdout: "pipe", stderr: "pipe" });
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const text of ["full", " ", "output"]) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    _argvExecDeps.spawn = () => ({ ...proc, pid: 0, stdout });
    const onOutput = mock(() => {
      throw new Error("observer failed");
    });
    const options = { argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000, onOutput };
    const result = await runArgv(options);
    expect(onOutput).toHaveBeenCalledTimes(3);
    expect(result.stdout).toBe("full output");
  });

  test("AC-8: no options still kill a hung process at timeoutMs", async () => {
    const { clock, kill } = controlledRun();
    const result = runArgv({ argv: ["fake"], cwd: process.cwd(), timeoutMs: 1000 });
    await clock.advance(999);
    expect(kill).not.toHaveBeenCalled();
    await clock.advance(1);
    expect((await result).timedOut).toBe(true);
    // Signal 0 only probes the group for survivors.
    expect(kill.mock.calls.map((call) => call[1]).filter((signal) => signal !== 0)).toEqual(["SIGKILL"]);
    expect(clock.pending()).toBe(0);
  });
});

describe("runArgv", () => {
  test("returns exit code and stdout without a shell", async () => {
    const result = await runArgv({ argv: ["echo", "hello"], cwd: process.cwd(), timeoutMs: 5000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.timedOut).toBe(false);
  });

  test("does not interpret shell metacharacters", async () => {
    // With a shell this would print "a" and run `echo b`. Without one, the
    // whole string is a single argument to echo.
    const result = await runArgv({ argv: ["echo", "a; echo b"], cwd: process.cwd(), timeoutMs: 5000 });
    expect(result.stdout.trim()).toBe("a; echo b");
  });

  test("reports timedOut and a non-zero exit when the deadline passes", async () => {
    const result = await runArgv({ argv: ["sleep", "5"], cwd: process.cwd(), timeoutMs: 250 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  test("applies the env overlay to the child", async () => {
    const result = await runArgv({
      argv: ["sh", "-c", "printenv NAX_TEST_OVERLAY || true"],
      cwd: process.cwd(),
      timeoutMs: 5000,
      env: { NAX_TEST_OVERLAY: "on" },
    });
    expect(result.stdout.trim()).toBe("on");
  });

  test("strips the named environment variables from the child", async () => {
    process.env.NAX_TEST_SECRET = "leaked";
    try {
      const result = await runArgv({
        argv: ["sh", "-c", "printenv NAX_TEST_SECRET || true"],
        cwd: process.cwd(),
        timeoutMs: 5000,
        stripEnvVars: ["NAX_TEST_SECRET"],
      });
      expect(result.stdout).not.toContain("leaked");
    } finally {
      process.env.NAX_TEST_SECRET = undefined;
    }
  });
});

describe("US-001 runArgv abort & drain", () => {
  withDepsRestore(_argvExecDeps);

  let root: string;
  beforeEach(() => {
    root = makeTempDir("argv-exec-");
  });
  afterEach(() => cleanupTempDir(root));

  let markers = 0;
  /** A `sleep` no other run on this machine uses: survivors() searches every process. */
  function uniqueSleep(): string {
    markers += 1;
    return `sleep ${4_000_000 + process.pid * 10 + markers}`;
  }

  /** The first SIGKILL reaches only the leader, as when a child is forked while the group is being killed. */
  function missFirstGroupKill(): void {
    const real = _argvExecDeps.killProcessGroup;
    let missed = false;
    _argvExecDeps.killProcessGroup = (pid, signal, opts) => {
      if (missed || signal !== "SIGKILL") return real(pid, signal, opts);
      missed = true;
      return process.kill(pid, signal);
    };
  }

  function survivors(marker: string): string {
    const r = Bun.spawnSync(["/bin/sh", "-c", `ps -e -o args | grep '${marker}' | grep -v grep || true`]);
    return r.stdout.toString().trim();
  }

  test.each([0, 7])("#3171: redirected children cannot outlive a shell exiting %i", async (code) => {
    const result = await runArgv({
      argv: ["sh", "-c", `(sleep 5 >server.log 2>&1 & echo $!) && exit ${code}`],
      cwd: root,
      timeoutMs: 3000,
    });
    expect(result.exitCode).toBe(code);
    expect(result.orphansKilled).toBe(true);
    const child = Number(result.stdout.trim());
    expect(child).toBeGreaterThan(1);
    await waitForCondition(
      () => {
        try {
          process.kill(child, 0);
          return false;
        } catch (error) {
          return error instanceof Error && "code" in error && error.code === "ESRCH";
        }
      },
      2000,
      25,
    );
  });

  test("#3171: cleanup leaves a concurrent command running", async () => {
    const ready = join(root, "ready");
    const peer = runArgv({
      argv: ["sh", "-c", "touch ready; while [ ! -f done ]; do sleep 0.05; done; echo finished"],
      cwd: root,
      timeoutMs: 5000,
    });
    await waitForFile(ready, 2000);
    const result = await runArgv({ argv: ["sh", "-c", "(sleep 5 >/dev/null 2>&1 &)"], cwd: root, timeoutMs: 2000 });
    await runArgv({ argv: ["touch", "done"], cwd: root, timeoutMs: 2000 });
    expect(result.orphansKilled).toBe(true);
    expect((await peer).stdout.trim()).toBe("finished");
  });

  test("#3171: permission failure cannot be reported as successful cleanup", async () => {
    _argvExecDeps.spawn = makeSpawn(() => ({ pid: 12345 })).spawn;
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });
    try {
      const result = await runArgv({ argv: ["fake"], cwd: root, timeoutMs: 1000 });
      expect(result.exitCode).toBe(0);
      expect(result.orphansKilled).toBe(false);
      expect(result.processCleanup).toEqual({ pgid: 12345, failed: true });
      expect(kill).toHaveBeenCalledTimes(1);
    } finally {
      kill.mockRestore();
    }
  });

  test("#3171: escalation only signals the detached group after the leader exits", async () => {
    _argvExecDeps.spawn = makeSpawn(() => ({ pid: 12345 })).spawn;
    const send = mock((..._args: Parameters<typeof _argvExecDeps.killProcessGroup>) => true);
    _argvExecDeps.killProcessGroup = send;
    const result = await runArgv({ argv: ["fake"], cwd: root, timeoutMs: 1000 });
    expect(send.mock.calls).toEqual(
      ([0, "SIGTERM", "SIGKILL"] as const).map((signal) => [
        12345,
        signal,
        { singleProcessFallback: false, throwOnGroupError: true },
      ]),
    );
    expect(result.processCleanup).toEqual({ pgid: 12345, signal: "SIGKILL" });
  });

  test("US-001 AC1-AC4: a background process holding stdout is drained — orphansKilled, not timedOut, started, under 5 s, no survivor", async () => {
    const started = Date.now();
    const sleeper = uniqueSleep();
    const result = await withTimeout(
      runArgv({ argv: ["sh", "-c", `${sleeper} & echo started`], cwd: root, timeoutMs: 1500 }),
      5_000,
      "US-001 drain settle",
    );
    expect(result.stdout).toContain("started");
    expect(result.orphansKilled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
    await waitForCondition(() => survivors(sleeper) === "", 3_000, 50);
  }, 20_000);

  test("US-001 AC5-AC6: aborting during a long command SIGKILLs the group and resolves aborted with no survivor", async () => {
    const controller = new AbortController();
    const sleeper = uniqueSleep();
    const pidFile = join(root, "pid");
    const runPromise = runArgv({
      argv: ["sh", "-c", `echo $$ > ${pidFile}; ${sleeper}`],
      cwd: root,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    await waitForFile(pidFile, 5_000);
    controller.abort();
    const result = await withTimeout(runPromise, 5_000, "US-001 abort settle");
    expect(result.aborted).toBe(true);
    await waitForCondition(() => survivors(sleeper) === "", 3_000, 50);
  }, 20_000);

  test.each(["abort", "timeout"])(
    "#3250: a child the first group kill missed does not survive (%s)",
    async (cause) => {
      missFirstGroupKill();
      const controller = new AbortController();
      const sleeper = uniqueSleep();
      const ready = join(root, "ready");
      const pending = runArgv({
        argv: ["sh", "-c", `${sleeper} & touch ${ready}; wait`],
        cwd: root,
        timeoutMs: cause === "timeout" ? 500 : 60_000,
        signal: controller.signal,
      });
      await waitForFile(ready, 5_000);
      if (cause === "abort") controller.abort();
      const result = await withTimeout(pending, 5_000, "#3250 settle");
      expect(result.aborted).toBe(cause === "abort");
      expect(result.timedOut).toBe(cause === "timeout");
      try {
        await waitForCondition(() => survivors(sleeper) === "", 2_000, 50);
      } finally {
        Bun.spawnSync(["pkill", "-KILL", "-f", `^${sleeper}$`]);
      }
    },
    20_000,
  );

  test("US-001 AC7: an already-aborted signal never spawns and resolves aborted with exitCode -1", async () => {
    const stub = makeSpawn();
    _argvExecDeps.spawn = stub.spawn;
    const controller = new AbortController();
    controller.abort();
    const result = await runArgv({
      argv: ["echo", "hi"],
      cwd: root,
      timeoutMs: 5000,
      signal: controller.signal,
    });
    expect(stub.calls).toHaveLength(0);
    expect(result.aborted).toBe(true);
    expect(result.exitCode).toBe(-1);
  });

  test("US-001 AC8: a command writing 256 KiB to stdout and exiting is fully drained with orphansKilled false", async () => {
    const result = await runArgv({
      argv: ["awk", 'BEGIN { for (i = 0; i < 262144; i++) printf "x" }'],
      cwd: root,
      timeoutMs: 10_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toHaveLength(262144);
    expect(result.orphansKilled).toBe(false);
  });

  test("output past the capture cap keeps its head and tail, drops the middle, and still drains to EOF", async () => {
    _argvExecDeps.streamCaptureBytes = 1000;
    const result = await runArgv({
      argv: ["awk", 'BEGIN { printf "HEAD"; for (i = 0; i < 262144; i++) printf "x"; printf "TAIL" }'],
      cwd: root,
      timeoutMs: 10_000,
    });
    // Read to EOF, not cut off: the child exits 0 rather than dying on a closed pipe.
    expect(result.exitCode).toBe(0);
    expect(result.orphansKilled).toBe(false);
    expect(result.stdout.startsWith("HEAD")).toBe(true);
    expect(result.stdout.endsWith("TAIL")).toBe(true);
    expect(result.stdout).toContain(`[... ${262152 - 1000} bytes of output omitted ...]`);
    expect(result.stdout.length).toBeLessThan(1100);
  });

  test("the tail cut never opens on a split multi-byte character", async () => {
    _argvExecDeps.streamCaptureBytes = 11; // half = 5 bytes, so the tail cut falls inside a 2-byte "é"
    const result = await runArgv({ argv: ["printf", "%s", "aaaaaéééééééé"], cwd: root, timeoutMs: 10_000 });
    expect(result.stdout).not.toContain("\uFFFD");
    expect(result.stdout.startsWith("aaaaa")).toBe(true);
    expect(result.stdout.endsWith("éé")).toBe(true);
  });

  test("US-001 AC9: a deadline timeout resolves timedOut true and aborted false", async () => {
    const result = await runArgv({ argv: ["sleep", "5"], cwd: root, timeoutMs: 250 });
    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
  });

  test("a deadline that expires while background output is draining reports a timeout", async () => {
    const sleeper = uniqueSleep();
    const result = await runArgv({
      argv: ["sh", "-c", `${sleeper} & echo started`],
      cwd: root,
      timeoutMs: 250,
    });
    expect(result.stdout).toContain("started");
    expect(result.timedOut).toBe(true);
    await waitForCondition(() => survivors(sleeper) === "", 3_000, 50);
  });

  test("US-001 AC10: runArgv removes its abort listener when it settles on a never-aborted signal", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    let removals = 0;
    const originalRemove = signal.removeEventListener.bind(signal);
    signal.removeEventListener = (type, callback, options) => {
      if (type === "abort") removals += 1;
      return originalRemove(type, callback, options);
    };
    const result = await runArgv({ argv: ["echo", "hi"], cwd: root, timeoutMs: 5000, signal });
    expect(result.exitCode).toBe(0);
    expect(removals).toBeGreaterThan(0);
  });

  test("#2986: onSpawn runs once after the spawn, and a throw does not fail the command", async () => {
    let calls = 0;
    const result = await runArgv({
      argv: ["echo", "hi"],
      cwd: root,
      timeoutMs: 5000,
      onSpawn: () => {
        calls += 1;
        throw new Error("observer failed");
      },
    });
    expect(calls).toBe(1);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hi");
  });
});

describe("runArgv environment stripping by platform (US-004 B4)", () => {
  withDepsRestore(_argvExecDeps);

  /** The child's effective environment for one `runArgv` call, off a stubbed spawn. */
  async function childEnv(stripEnvVars: readonly string[]): Promise<Record<string, string | undefined>> {
    const stub = makeSpawn();
    _argvExecDeps.spawn = stub.spawn;
    process.env.Api_Key = "leaked";
    try {
      await runArgv({ argv: ["echo", "hi"], cwd: process.cwd(), timeoutMs: 5000, stripEnvVars });
      return stub.lastEnv();
    } finally {
      process.env.Api_Key = undefined;
    }
  }

  test("on win32 a differently cased variable is stripped from the child's environment", async () => {
    _argvExecDeps.platform = () => "win32";

    const env = await childEnv(["API_KEY"]);

    expect("Api_Key" in env).toBe(false);
    expect(env.PATH).toBeDefined();
  });

  test("on POSIX the same variable survives an exact-name strip", async () => {
    _argvExecDeps.platform = () => "darwin";

    const env = await childEnv(["API_KEY"]);

    expect(env.Api_Key).toBe("leaked");
  });
});

describe("runArgv env overlay with a __proto__ variable name", () => {
  withDepsRestore(_argvExecDeps);

  test("a __proto__ overlay entry is defined as an own env property", async () => {
    const stub = makeSpawn();
    _argvExecDeps.spawn = stub.spawn;
    const overlay: Record<string, string> = { ["__proto__"]: "proto-value", EXAMPLE_REGION: "eu-west-1" };
    await runArgv({ argv: ["echo", "hi"], cwd: process.cwd(), timeoutMs: 5000, env: overlay });
    const env = stub.lastEnv();
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("proto-value");
    expect(Object.keys(env)).toContain("__proto__");
    expect(env.EXAMPLE_REGION).toBe("eu-west-1");
    expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
  });
});
