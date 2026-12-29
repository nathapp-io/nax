/**
 * The wall-clock cap nax runs commands under (#3252, #3255): a timeout must end the
 * command even when it, or something it started, ignores SIGTERM or keeps a
 * pipe open.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir, waitForCondition, withDepsRestore, withTimeout } from "@test/helpers";
import { defaultRun as forgeRun } from "@/forge/deps";
import { defaultRun as autoPrRun } from "@/plugins/builtin/auto-pr";
import { _runCappedDeps, runCapped } from "@/quality/run-capped";

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe.each([
  { name: "forge", run: forgeRun, label: "[forge]" },
  { name: "auto-pr", run: autoPrRun, label: "[auto-pr]" },
])("$name: the timeout ends a command that will not stop", ({ run, label }) => {
  withDepsRestore(_runCappedDeps);
  let dir: string;
  let pids: number[];

  beforeEach(() => {
    dir = makeTempDir("nax-run-capped-");
    pids = [];
    _runCappedDeps.killGraceMs = 200;
    _runCappedDeps.drainMs = 200;
  });
  afterEach(() => {
    for (const pid of pids) if (!isGone(pid)) process.kill(pid, "SIGKILL");
    cleanupTempDir(dir);
  });

  async function childPid(): Promise<number> {
    const pid = Number((await Bun.file(join(dir, "child")).text()).trim());
    expect(pid).toBeGreaterThan(1);
    pids.push(pid);
    return pid;
  }

  test("a command that ignores SIGTERM is killed after the grace period", async () => {
    const started = Date.now();
    const result = await run(
      ["sh", "-c", "trap '' TERM; echo partial; i=0; while [ $i -lt 120 ]; do sleep 0.1; i=$((i+1)); done"],
      {
        cwd: dir,
        timeoutMs: 2_000,
      },
    );
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("partial\n");
    expect(result.stderr).toContain(`${label} command killed after 2000ms timeout`);
  }, 30_000);

  test("a child that ignores SIGTERM does not outlive the command that started it", async () => {
    const started = Date.now();
    const script =
      "sh -c 'trap \"\" TERM; echo $$ > child; i=0; while [ $i -lt 120 ]; do sleep 0.1; i=$((i+1)); done' & wait";
    const result = await run(["sh", "-c", script], { cwd: dir, timeoutMs: 2_000 });
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(result.exitCode).not.toBe(0);
    const child = await childPid();
    await waitForCondition(() => isGone(child), 1_000, 25);
  }, 30_000);

  test("a process that left the group and holds the pipes does not block the result", async () => {
    const detach = `const c = require("node:child_process").spawn("sleep", ["12"], { detached: true, stdio: "inherit" }); require("node:fs").writeFileSync("child", String(c.pid)); c.unref();`;
    const started = Date.now();
    const result = await run([process.execPath, "-e", detach], { cwd: dir, timeoutMs: 2_000 });
    await childPid();
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(result.exitCode).toBe(124);
  }, 30_000);
});

describe("runCapped", () => {
  withDepsRestore(_runCappedDeps);

  test("a command still running when nax exits is stopped with it", async () => {
    const dir = makeTempDir("nax-run-capped-exit-");
    let child = 0;
    try {
      const source = join(import.meta.dir, "../../../src/quality/run-capped.ts");
      await Bun.write(
        join(dir, "host.ts"),
        `import { runCapped } from ${JSON.stringify(source)};
        void runCapped(["sh", "-c", "echo $$ > child.tmp && mv child.tmp child; exec sleep 30"], { cwd: ${JSON.stringify(dir)}, env: process.env, timeoutMs: 60_000, label: "t" });
        while (!(await Bun.file(${JSON.stringify(join(dir, "child"))}).exists())) await Bun.sleep(10);
        process.exit(130);`,
      );
      const host = Bun.spawn([process.execPath, join(dir, "host.ts")], { stdout: "ignore", stderr: "ignore" });
      expect(await host.exited).toBe(130);
      child = Number((await Bun.file(join(dir, "child")).text()).trim());
      expect(child).toBeGreaterThan(1);
      await waitForCondition(() => isGone(child), 2_000, 25);
    } finally {
      if (child > 1 && !isGone(child)) process.kill(child, "SIGKILL");
      cleanupTempDir(dir);
    }
  }, 20_000);

  test("a leader that never exits, even after SIGKILL, does not hold the result", async () => {
    _runCappedDeps.killGraceMs = 100;
    _runCappedDeps.drainMs = 100;
    let pid = 0;
    _runCappedDeps.killProcessGroup = (target, signal) => {
      pid = target;
      return signal !== 0;
    };
    try {
      const run = runCapped(["sleep", "30"], { cwd: "/tmp", env: process.env, timeoutMs: 100, label: "t" });
      const result = await withTimeout(run, 5_000, "stuck leader");
      expect(result.exitCode).toBe(124);
      expect(result.stderr).toContain("[t] command killed after 100ms timeout");
    } finally {
      if (pid > 1) process.kill(pid, "SIGKILL");
    }
  }, 20_000);
});
