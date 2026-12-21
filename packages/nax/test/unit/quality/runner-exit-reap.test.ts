/**
 * Group cleanup after a quality command exits on its own (#3184).
 *
 * The /bin/sh leader's exit does not end its process group: a member the
 * command left behind (a dev server its test started, a `&` job) keeps running,
 * re-parented to pid 1, after the run has ended. The exit lane therefore probes
 * the group and puts whatever is left through the same SIGTERM, grace period,
 * SIGKILL escalation the wall deadline uses, returning as soon as the group is empty.
 *
 * The first block drives the lifecycle through `_qualityRunnerDeps` on a virtual
 * clock; the second runs real children, since only a real group can show that no
 * member is left alive.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeClock, makeSpawn, makeSpawnResult, withWarnSpy } from "@test/helpers";
import { _qualityRunnerDeps, type QualityCommandResult, runQualityCommand } from "@/quality/runner";
import { REAP_POLL_MS } from "@/quality/runner-lifecycle";

const GRACE_MS = 5_000;
const PID = 4321;

interface KillCall {
  pid: number;
  signal: string | number;
  fallback: boolean | undefined;
}

const PROBE: KillCall = { pid: PID, signal: 0, fallback: false };
const SIGTERM: KillCall = { pid: PID, signal: "SIGTERM", fallback: false };
const SIGKILL: KillCall = { pid: PID, signal: "SIGKILL", fallback: false };

describe("runQualityCommand — group members left behind by a normal exit (#3184)", () => {
  let original: typeof _qualityRunnerDeps;
  let kills: KillCall[];
  let clock: ReturnType<typeof makeFakeClock>;
  /** Whether a member survives the leader, and whether SIGTERM ends it. */
  let survivor: "none" | "dies-on-sigterm" | "ignores-sigterm";
  let groupAlive: boolean;

  beforeEach(() => {
    original = { ..._qualityRunnerDeps };
    kills = [];
    survivor = "none";
    clock = makeFakeClock();
    _qualityRunnerDeps.setTimeout = clock.setTimeout as typeof _qualityRunnerDeps.setTimeout;
    _qualityRunnerDeps.clearTimeout = clock.clearTimeout as typeof _qualityRunnerDeps.clearTimeout;
    _qualityRunnerDeps.killProcessGroup = (pid, signal, opts) => {
      kills.push({ pid, signal, fallback: opts?.singleProcessFallback });
      if (signal === 0) return groupAlive;
      if (signal === "SIGKILL" || survivor === "dies-on-sigterm") groupAlive = false;
      return true;
    };
  });

  afterEach(() => {
    Object.assign(_qualityRunnerDeps, original);
  });

  /** Run a fake command whose leader exits with `exitCode` at once. */
  function start(exitCode: number): Promise<QualityCommandResult> {
    groupAlive = survivor !== "none";
    _qualityRunnerDeps.spawn = makeSpawn(() => makeSpawnResult({ pid: PID, exitCode, stdout: "out\n" })).spawn;
    return runQualityCommand({ commandName: "testScoped", command: "stub", workdir: "/tmp/project" });
  }

  /** Every call that delivered a signal, the signal-0 probes left out. */
  const signals = (): KillCall[] => kills.filter((call) => call.signal !== 0);

  /** Step virtual time until the run settles. */
  async function settle(pending: Promise<QualityCommandResult>): Promise<QualityCommandResult> {
    let done = false;
    void pending.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    for (let step = 0; step < 50 && !done; step++) await clock.advance(1_000);
    return await pending;
  }

  test("an empty group costs one probe: no signal, no timer, no delay", async () => {
    const result = await start(0);

    expect(result).toMatchObject({ success: true, exitCode: 0, timedOut: false, output: "out\n" });
    expect(kills).toEqual([PROBE]);
    expect(clock.pending()).toBe(0);
  });

  test("a surviving member is SIGTERMed, and nothing more once the group is empty", async () => {
    survivor = "dies-on-sigterm";
    const result = await start(1);

    expect(result).toMatchObject({ success: false, exitCode: 1, timedOut: false, output: "out\n" });
    expect(kills).toEqual([PROBE, SIGTERM, PROBE]);
    expect(clock.pending()).toBe(0);
  });

  test("returns as soon as a slow member is gone, without waiting out the grace period", async () => {
    survivor = "ignores-sigterm";
    const pending = start(0);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await clock.advance(1_000);
    expect(settled).toBe(false);
    groupAlive = false;
    await clock.advance(REAP_POLL_MS);
    await pending;

    expect(signals()).toEqual([SIGTERM]);
    expect(clock.pending()).toBe(0);
  });

  test("a member that ignores SIGTERM is SIGKILLed after the grace period", async () => {
    survivor = "ignores-sigterm";
    const pending = start(1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await clock.advance(GRACE_MS - 1);
    expect(settled).toBe(false);
    expect(signals()).toEqual([SIGTERM]);

    const result = await settle(pending);
    expect(signals()).toEqual([SIGTERM, SIGKILL]);
    // The leader's own result is kept: the cleanup is not a timeout.
    expect(result).toMatchObject({ success: false, exitCode: 1, timedOut: false });
    expect(clock.pending()).toBe(0);
  });

  test("a member that dies on the first SIGTERM costs one poll step, not the grace period (#3199)", async () => {
    // The shape a real run takes when its child is killed before it can ignore SIGTERM.
    survivor = "dies-on-sigterm";
    const pending = start(1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await clock.advance(REAP_POLL_MS - 1);
    expect(settled).toBe(false);
    await clock.advance(1);
    await pending;

    expect(signals()).toEqual([SIGTERM]);
    expect(clock.pending()).toBe(0);
  });

  test("never falls back to the leader's bare pid, which may already be reused", async () => {
    survivor = "ignores-sigterm";
    await settle(start(0));

    expect(kills.every((k) => k.fallback === false)).toBe(true);
  });

  test("the reap is logged with the command name, and an empty group logs nothing", async () => {
    await withWarnSpy(async (warnSpy) => {
      survivor = "dies-on-sigterm";
      await start(1);
      const reaps = warnSpy.mock.calls.filter((call) => String(call[1]).includes("left processes running"));
      expect(reaps).toHaveLength(1);
      expect(reaps[0]?.[0]).toBe("quality");
      expect(reaps[0]?.[2]).toMatchObject({ commandName: "testScoped", exitCode: 1 });

      warnSpy.mockClear();
      survivor = "none";
      await start(0);
      expect(warnSpy.mock.calls.filter((call) => String(call[1]).includes("left processes running"))).toEqual([]);
    });
  });
});

describe("runQualityCommand — a real leftover child (#3184)", () => {
  const leftovers: number[] = [];

  /** Run a one-line shell check through the runner itself, so the test sends no signal of its own. */
  async function sh(command: string): Promise<QualityCommandResult> {
    return await runQualityCommand({ commandName: "probe", command, workdir: import.meta.dir });
  }

  /** True while `pid` names a live process. */
  async function isAlive(pid: number): Promise<boolean> {
    return (await sh(`kill -0 ${pid} 2>/dev/null`)).success;
  }

  /** Assert the child is gone. Once it is, its pid may be reused, so the cleanup forgets it. */
  async function expectGone(pid: number, timeoutMs = 0): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    let alive = await isAlive(pid);
    while (alive && performance.now() < deadline) {
      await Bun.sleep(REAP_POLL_MS);
      alive = await isAlive(pid);
    }
    expect(alive).toBe(false);
    leftovers.splice(leftovers.indexOf(pid), 1);
  }

  afterEach(async () => {
    // Only a child a failed test left alive is still listed: it must not outlive this file.
    for (const pid of leftovers.splice(0)) await sh(`kill -9 ${pid} 2>/dev/null`);
  });

  /** Run `command`, which prints the pid of the child it leaves behind on its first line. */
  async function runLeaving(command: string): Promise<{ result: QualityCommandResult; childPid: number }> {
    const result = await runQualityCommand({ commandName: "testScoped", command, workdir: import.meta.dir });
    const childPid = Number(result.output.trim().split("\n")[0]);
    expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
    leftovers.push(childPid);
    return { result, childPid };
  }

  // The child's stdio is not the pipe, so the stream drain cannot notice it — the observed leak.
  test("a child left running when the shell exits is gone once the command returns", async () => {
    const { result, childPid } = await runLeaving("sleep 300 >/dev/null 2>&1 & echo $!; exit 1");

    expect(result).toMatchObject({ success: false, exitCode: 1, timedOut: false });
    // It dies on SIGTERM, so the reap returns long before the grace period is spent.
    expect(result.durationMs).toBeLessThan(GRACE_MS / 2);
    await expectGone(childPid);
  }, 20_000);

  test("a child that ignores SIGTERM is killed after the grace period", async () => {
    // The shell must not exit until the child has installed its trap: the reap SIGTERMs at once, and a
    // child still between fork and `trap` dies on that SIGTERM, returning after one poll step (~50 ms)
    // instead of the grace period (#3199). The child creates `ready` only after the trap is set.
    const dir = mkdtempSync(join(tmpdir(), "nax-reap-"));
    const ready = join(dir, "ready");
    try {
      // An ignored signal stays ignored across exec, so the sleep ignores SIGTERM too.
      const { result, childPid } = await runLeaving(
        `(trap '' TERM; : > "${ready}"; exec sleep 300) >/dev/null 2>&1 & ` +
          `while [ ! -e "${ready}" ]; do sleep 0.01; done; echo $!; exit 1`,
      );

      expect(result).toMatchObject({ exitCode: 1, timedOut: false });
      // A short return means the child died on the first SIGTERM, not that the group probe missed it.
      expect(
        result.durationMs,
        `returned after ${result.durationMs} ms; output: ${result.output}`,
      ).toBeGreaterThanOrEqual(GRACE_MS - 500);
      // The runner returns after sending SIGKILL. The OS may still report the PID
      // until the child exits and its new parent reaps it.
      await expectGone(childPid, 1_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
