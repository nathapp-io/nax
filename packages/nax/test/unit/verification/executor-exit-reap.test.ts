import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { killProcessGroup } from "@nathapp/nax-agent/internal";
import { makeSpawn, withEmptyGroupProbe } from "@test/helpers";
import { addSink, initLogger, type LogEntry, resetLogger } from "@/logger";
import { _executorDeps, executeWithTimeout } from "@/verification";

const originals = { ..._executorDeps };
let signals: Array<{ signal: string | number; fallback: boolean | undefined }> = [];
let groupAlive = true;
let logs: LogEntry[] = [];

beforeEach(() => {
  signals = [];
  groupAlive = true;
  logs = [];
  resetLogger();
  initLogger({ level: "debug" });
  addSink((entry) => logs.push(entry));
  _executorDeps.spawn = makeSpawn().spawn;
  _executorDeps.killProcessGroup = (_pid, signal, opts) => {
    signals.push({ signal, fallback: opts?.singleProcessFallback });
    if (signal === 0) return groupAlive;
    if (signal === "SIGTERM") groupAlive = false;
    return true;
  };
  _executorDeps.setTimeout = (fn, ms) => setTimeout(fn, ms);
  _executorDeps.clearTimeout = () => {};
});

afterEach(() => {
  Object.assign(_executorDeps, originals);
  resetLogger();
});

describe("executeWithTimeout normal-exit group reaping", () => {
  test("AC-1/2: signals SIGTERM and escalates to SIGKILL when a leftover survives grace", async () => {
    _executorDeps.killProcessGroup = (_pid, signal, opts) => {
      signals.push({ signal, fallback: opts?.singleProcessFallback });
      if (signal === 0) return true;
      return true;
    };
    const result = await executeWithTimeout("ignored", 2, undefined, { gracePeriodMs: 1 });
    expect(signals.map((call) => call.signal)).toContain("SIGTERM");
    expect(signals.map((call) => call.signal)).toContain("SIGKILL");
    expect(signals.every((call) => call.fallback === false)).toBe(true);
    expect(result.success).toBe(true);
  });

  test("AC-3/4: empty group gets only a signal-0 probe with fallback disabled", async () => {
    groupAlive = false;
    await executeWithTimeout("ignored", 2);
    expect(signals).toEqual([{ signal: 0, fallback: false }]);
  });

  test("AC-5/6: reaping preserves exit fields and logs one verification warning", async () => {
    _executorDeps.spawn = makeSpawn(() => "done").spawn;
    const result = await executeWithTimeout("ignored", 2, undefined, { gracePeriodMs: 1 });
    expect(result).toMatchObject({ exitCode: 0, success: true, timeout: false, output: "done\n" });
    const warnings = logs.filter((entry) => entry.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ stage: "verification" });
  });

  test("AC-9: keepBackgroundProcesses skips group probes that a normal invocation makes", async () => {
    groupAlive = false;
    await executeWithTimeout("ignored", 2);
    expect(signals).toEqual([{ signal: 0, fallback: false }]);
    signals = [];

    await executeWithTimeout("ignored", 2, undefined, { keepBackgroundProcesses: true });
    expect(signals).toEqual([]);
  });

  test("AC-11: keepBackgroundProcesses does not disable timeout termination", async () => {
    _executorDeps.spawn = makeSpawn(() => ({ hang: true })).spawn;
    const result = await executeWithTimeout("ignored", 0.001, undefined, {
      keepBackgroundProcesses: true,
      gracePeriodMs: 1,
    });
    expect(result.timeout).toBe(true);
    expect(signals.some((call) => call.signal === "SIGTERM")).toBe(true);
  });

  test("AC-7/8: real background child is reaped and prior output is retained", async () => {
    _executorDeps.spawn = originals.spawn;
    _executorDeps.killProcessGroup = originals.killProcessGroup;
    const result = await executeWithTimeout('printf "before-exit:%s\\n" "$$"; sleep 30 &', 5, undefined, {
      gracePeriodMs: 100,
    });
    const output = result.output ?? "";
    expect(output).toContain("before-exit:");
    expect(result.success).toBe(true);
    expect(result.timeout).toBe(false);
    const pid = Number(output.match(/before-exit:(\d+)/)?.[1]);
    expect(Number.isInteger(pid)).toBe(true);
    expect(killProcessGroup(pid, 0, { singleProcessFallback: false })).toBe(false);
  }, 10_000);
});

test("normal-exit reaper always disables single-process fallback", async () => {
  const groupKill = withEmptyGroupProbe((_pid, signal, opts) => {
    signals.push({ signal, fallback: opts?.singleProcessFallback });
    return true;
  });
  _executorDeps.killProcessGroup = groupKill;
  await executeWithTimeout("ignored", 2, undefined, { gracePeriodMs: 0 });
  expect(signals.every((call) => call.fallback === false)).toBe(true);
});
