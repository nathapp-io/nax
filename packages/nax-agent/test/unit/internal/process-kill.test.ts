import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { killProcessGroup, sweepKilledGroup } from "#src/internal/process-kill";

describe("sweepKilledGroup", () => {
  type Send = typeof killProcessGroup;
  const groupOnly = { singleProcessFallback: false };

  test("sends nothing to an empty group", async () => {
    const signals: unknown[] = [];
    const send: Send = (_pid, signal) => {
      signals.push(signal);
      return false;
    };
    await sweepKilledGroup(1234, send);
    expect(signals).toEqual([0]);
  });

  test("kills until the group is empty, never falling back to the bare pid", async () => {
    const calls: unknown[][] = [];
    const send: Send = (...args) => {
      calls.push(args);
      return calls.length < 5;
    };
    await sweepKilledGroup(1234, send);
    expect(calls).toEqual([0, "SIGKILL", 0, "SIGKILL", 0].map((signal) => [1234, signal, groupOnly]));
  });

  test("gives up on a group that never empties", async () => {
    let calls = 0;
    const started = Date.now();
    await sweepKilledGroup(1234, () => {
      calls += 1;
      return true;
    });
    expect(calls).toBe(10);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a throwing kill ends the sweep without rejecting", async () => {
    await sweepKilledGroup(1234, () => {
      throw new Error("EPERM");
    });
  });
});

describe("killProcessGroup", () => {
  let originalKill: typeof process.kill;

  beforeEach(() => {
    originalKill = process.kill;
  });

  afterEach(() => {
    process.kill = originalKill;
  });

  test("kills process group (negative PID) successfully", () => {
    const killCalls: Array<{ pid: number | string; signal?: string | number }> = [];

    process.kill = ((pid, signal) => {
      killCalls.push({ pid, signal });
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(true);
    expect(killCalls).toEqual([{ pid: -1234, signal: "SIGTERM" }]);
  });

  test("falls back to single process kill when group kill fails with ESRCH", () => {
    const killCalls: Array<{ pid: number | string; signal?: string | number }> = [];

    process.kill = ((pid, signal) => {
      killCalls.push({ pid, signal });
      // First call (group kill) fails with ESRCH
      if (killCalls.length === 1) {
        const err = new Error("No such process");
        (err as NodeJS.ErrnoException).code = "ESRCH";
        throw err;
      }
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(true);
    expect(killCalls.length).toBe(2);
    expect(killCalls[0]).toEqual({ pid: -1234, signal: "SIGTERM" });
    expect(killCalls[1]).toEqual({ pid: 1234, signal: "SIGTERM" });
  });

  test("with singleProcessFallback:false an empty group is not retried against the bare pid", () => {
    const killCalls: Array<{ pid: number | string; signal?: string | number }> = [];
    const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
      killCalls.push({ pid, signal });
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });

    try {
      const result = killProcessGroup(1234, "SIGKILL", { singleProcessFallback: false });

      expect(result).toBe(false);
      expect(killCalls).toEqual([{ pid: -1234, signal: "SIGKILL" }]);
    } finally {
      spy.mockRestore();
    }
  });

  test("returns false when both group and process kill fail with ESRCH", () => {
    process.kill = ((_pid, _signal) => {
      const err = new Error("No such process");
      (err as NodeJS.ErrnoException).code = "ESRCH";
      throw err;
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(false);
  });

  test("returns true when group kill succeeds", () => {
    process.kill = ((_pid, _signal) => {
      // Group kill succeeds
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(true);
  });

  test("returns true when single process kill succeeds after group kill fails with ESRCH", () => {
    let callCount = 0;

    process.kill = ((_pid, _signal) => {
      callCount++;
      if (callCount === 1) {
        // Group kill fails
        const err = new Error("No such process");
        (err as NodeJS.ErrnoException).code = "ESRCH";
        throw err;
      }
      // Single process kill succeeds
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(true);
  });

  test("returns true for non-ESRCH errors in group kill", () => {
    process.kill = ((pid, _signal) => {
      if (pid === -1234) {
        // Group kill fails with different error (EPERM, etc.)
        const err = new Error("Operation not permitted");
        (err as NodeJS.ErrnoException).code = "EPERM";
        throw err;
      }
    }) as typeof process.kill;

    const result = killProcessGroup(1234, "SIGTERM");

    expect(result).toBe(true);
  });

  test("supports SIGKILL signal", () => {
    const killCalls: Array<{ pid: number | string; signal?: string | number }> = [];

    process.kill = ((pid, signal) => {
      killCalls.push({ pid, signal });
    }) as typeof process.kill;

    const result = killProcessGroup(5678, "SIGKILL");

    expect(result).toBe(true);
    expect(killCalls[0]).toEqual({ pid: -5678, signal: "SIGKILL" });
  });

  test("supports numeric signal codes", () => {
    const killCalls: Array<{ pid: number | string; signal?: string | number }> = [];

    process.kill = ((pid, signal) => {
      killCalls.push({ pid, signal });
    }) as typeof process.kill;

    const result = killProcessGroup(9999, 9); // SIGKILL

    expect(result).toBe(true);
    expect(killCalls[0]).toEqual({ pid: -9999, signal: 9 });
  });
});

describe("killProcessGroup refuses a pid that would reach other processes", () => {
  test.each([0, 1, -1, -1234, Number.NaN])("pid %p signals nothing and returns false", (pid) => {
    const spy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect(killProcessGroup(pid, "SIGKILL")).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
