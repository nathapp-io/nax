/**
 * Hook validation test — ensure ReDoS vulnerability is fixed
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir, useUntrustedRegistry, waitForCondition } from "@test/helpers";
import type { LoadedHooksConfig } from "@/hooks/runner";
import { _hookRunnerDeps, executeHook, fireHook, validateHookCommand } from "@/hooks/runner";
import type { HookContext, HooksConfig } from "@/hooks/types";
import { markTrusted } from "@/trust";

describe("fireHook — US-005 trust backstop", () => {
  useUntrustedRegistry();
  let project = "";
  afterEach(() => cleanupTempDir(project));

  const ctx: HookContext = { event: "on-start", feature: "trust-test" };

  test("US-005 AC9: rejects an untrusted project hook with PROJECT_UNTRUSTED and hooks surface", async () => {
    project = makeTempDir();
    const config: LoadedHooksConfig = { hooks: { "on-start": { command: "" } } };
    await expect(fireHook(config, "on-start", ctx, project)).rejects.toMatchObject({
      code: "PROJECT_UNTRUSTED",
      context: { surface: "hooks" },
    });
  });

  test("US-005 AC10: does not execute an untrusted project hook", async () => {
    project = makeTempDir();
    const marker = join(project, "hook-ran");
    // The command must write the marker when executed — otherwise the absence
    // assertion below is vacuous (an empty command can never create the file,
    // so it proves nothing about the trust backstop). Quoted so the argv parser
    // keeps a space-containing temp path as one token.
    const config: LoadedHooksConfig = { hooks: { "on-start": { command: `touch '${marker}'` } } };
    await expect(fireHook(config, "on-start", ctx, project)).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("US-005 AC11: a global hook runs and writes its marker without project trust", async () => {
    project = makeTempDir();
    const marker = join(project, "global-hook-ran");
    // Only a _global hook is configured — the project hooks map is empty, so
    // the untrusted project never reaches the backstop. The global hook is
    // operator-machine controlled (exempt from project trust) and must still
    // execute: fireHook resolves and the sentinel marker exists.
    const config: LoadedHooksConfig = {
      hooks: {},
      _global: { hooks: { "on-start": { command: `touch '${marker}'` } } },
    };
    await fireHook(config, "on-start", ctx, project);
    expect(await Bun.file(marker).exists()).toBe(true);
  });

  test("US-005 AC10 control: the same sentinel command writes its marker once trusted", async () => {
    // Positive control for AC10: proves the sentinel command really executes
    // and creates the marker when the trust backstop allows it. Without this,
    // a broken sentinel (unresolvable binary, wrong quoting) would make AC10's
    // absence assertion pass vacuously — the exact failure mode under review.
    project = makeTempDir();
    const marker = join(project, "hook-ran");
    markTrusted(project);
    const config: LoadedHooksConfig = { hooks: { "on-start": { command: `touch '${marker}'` } } };
    await fireHook(config, "on-start", ctx, project);
    expect(await Bun.file(marker).exists()).toBe(true);
  });
});

describe("fireHook — output drain is bounded after the hook exits", () => {
  let project = "";
  const original = _hookRunnerDeps.streamDrainTimeoutMs;
  afterEach(() => {
    _hookRunnerDeps.streamDrainTimeoutMs = original;
    cleanupTempDir(project);
  });

  test("a hook that exits but leaves a background child holding stdout does not hang", async () => {
    project = makeTempDir();
    const marker = join(project, "hook-ran");
    const script = join(project, "notify.sh");
    // The background `sleep` inherits stdout, so the pipe stays open for 3s after the hook exits 0.
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nsleep 3 &\necho started\n`);
    chmodSync(script, 0o755);
    _hookRunnerDeps.streamDrainTimeoutMs = 50;
    const config: LoadedHooksConfig = { hooks: {}, _global: { hooks: { "on-start": { command: `'${script}'` } } } };

    const started = performance.now();
    await fireHook(config, "on-start", { event: "on-start", feature: "drain-test" }, project);

    expect(await Bun.file(marker).exists()).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("output written before the drain deadline is kept when a background child holds the pipe", async () => {
    project = makeTempDir();
    const script = join(project, "fail.sh");
    writeFileSync(script, "#!/bin/sh\nsleep 3 &\necho 'error: out-marker'\necho 'error: err-marker' >&2\nexit 1\n");
    chmodSync(script, 0o755);
    _hookRunnerDeps.streamDrainTimeoutMs = 100;

    const started = performance.now();
    const result = await executeHook({ command: `'${script}'` }, { event: "on-start", feature: "drain-test" }, project);

    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.success).toBe(false);
    expect(result.output).toContain("error: out-marker");
    expect(result.output).toContain("error: err-marker");
  });
});

describe("fireHook — a global config with no hooks map (US-002)", () => {
  let project = "";
  afterEach(() => cleanupTempDir(project));

  test("US-002 AC-6: runs the project hook when _global has no hooks key", async () => {
    project = makeTempDir();
    markTrusted(project);
    const marker = join(project, "project-hook-ran");
    // `HooksConfig.hooks` is required, but the loader casts unvalidated JSON, so
    // a global object without a `hooks` map reaches fireHook in production.
    // Deleting the key builds exactly that fixture without a cast.
    const global: HooksConfig = { hooks: {} };
    Reflect.deleteProperty(global, "hooks");
    const config: LoadedHooksConfig = {
      hooks: { "on-start": { command: `touch '${marker}'` } },
      _global: global,
    };

    await fireHook(config, "on-start", { event: "on-start", feature: "global-guard" }, project);

    expect(await Bun.file(marker).exists()).toBe(true);
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("executeHook — the group an exited or timed-out hook leaves behind (US-002, #3252)", () => {
  let project = "";
  const originalReapGroup = _hookRunnerDeps.reapGroup;
  afterEach(() => {
    _hookRunnerDeps.reapGroup = originalReapGroup;
    cleanupTempDir(project);
  });

  /** Write an executable hook script into the case's temp dir. */
  function writeScript(name: string, body: string): string {
    const script = join(project, name);
    writeFileSync(script, body);
    chmodSync(script, 0o755);
    return script;
  }

  const ctx: HookContext = { event: "on-start", feature: "reap-unit" };

  test("US-002 AC-8: calls reapGroup once with the spawned hook's pid", async () => {
    project = makeTempDir();
    const pidFile = join(project, "hook.pid");
    // A script runs under `#!` the kernel honours, so the shell IS the spawned
    // process and `$$` is the pid executeHook has.
    const script = writeScript("record-pid.sh", `#!/bin/sh\necho $$ > '${pidFile}'\n`);
    const reaped: number[] = [];
    _hookRunnerDeps.reapGroup = async (pid) => {
      reaped.push(pid);
      return false;
    };

    const result = await executeHook({ command: `'${script}'` }, ctx, project);

    const hookPid = Number((await Bun.file(pidFile).text()).trim());
    expect(Number.isInteger(hookPid) && hookPid > 1).toBe(true);
    expect(result.success).toBe(true);
    expect(reaped).toEqual([hookPid]);
  });

  test("#3252: a timed-out hook's child that ignores SIGTERM is killed", async () => {
    project = makeTempDir();
    const originalGrace = _hookRunnerDeps.killGraceMs;
    _hookRunnerDeps.killGraceMs = 200;
    // The hook gets 3 s: macOS can take over 500 ms to start a new script, and the child must be up first.
    const pidFile = join(project, "child.pid");
    const loop = "i=0; while [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done";
    const script = writeScript(
      "stubborn-child.sh",
      `#!/bin/sh\nsh -c 'trap "" TERM; echo $$ > "${pidFile}"; ${loop}' &\nwait\n`,
    );
    let child = 0;
    try {
      const result = await executeHook({ command: `'${script}'`, timeout: 3_000 }, ctx, project);
      expect(result).toEqual({ success: false, output: "Hook timed out after 3000ms" });
      child = Number((await Bun.file(pidFile).text()).trim());
      expect(child).toBeGreaterThan(1);
      await waitForCondition(() => !isAlive(child), 1_000, 25);
    } finally {
      _hookRunnerDeps.killGraceMs = originalGrace;
      if (child > 1 && isAlive(child)) process.kill(child, "SIGKILL");
    }
  }, 30_000);

  test("US-002 AC-9: returns the hook's normal result when reapGroup rejects", async () => {
    project = makeTempDir();
    const script = writeScript("greet.sh", "#!/bin/sh\necho hello\n");
    const reaps: number[] = [];
    _hookRunnerDeps.reapGroup = async (pid) => {
      reaps.push(pid);
      throw new Error("reap failed");
    };

    const result = await executeHook({ command: `'${script}'` }, ctx, project);

    // The rejection is swallowed, but it must have been reached: without a reap
    // call this case would pass on a runner that never reaps at all.
    expect(reaps).toHaveLength(1);
    expect(result).toEqual({ success: true, output: "hello" });
  });

  test("US-002 AC-11: returns the hook's normal result when the group is already empty", async () => {
    project = makeTempDir();
    const script = writeScript("greet.sh", "#!/bin/sh\necho hello\n");
    const reaps: number[] = [];
    _hookRunnerDeps.reapGroup = async (pid) => {
      reaps.push(pid);
      return false;
    };

    const result = await executeHook({ command: `'${script}'` }, ctx, project);

    expect(reaps).toHaveLength(1);
    expect(result).toEqual({ success: true, output: "hello" });
  });
});

describe("validateHookCommand - ReDoS Protection", () => {
  test("rejects command substitution $(..)", () => {
    expect(() => {
      validateHookCommand("echo $(whoami)");
    }).toThrow();
  });

  test("rejects backtick substitution", () => {
    expect(() => {
      validateHookCommand("echo `whoami`");
    }).toThrow();
  });

  test("pathological input completes quickly (ReDoS protection)", () => {
    // Test with pathological input that would cause catastrophic backtracking
    // if using greedy /\$\(.*\)/ pattern
    const pathologicalInput = "$((((((((((((((((((((x";

    const startTime = performance.now();
    try {
      validateHookCommand(pathologicalInput);
    } catch {
      // Expected to fail validation
    }
    const duration = performance.now() - startTime;

    // Should complete in under 100ms (would take seconds with ReDoS)
    expect(duration).toBeLessThan(100);
  });

  test("allows safe commands", () => {
    expect(() => {
      validateHookCommand("echo hello");
    }).not.toThrow();

    expect(() => {
      validateHookCommand("/usr/local/bin/my-script");
    }).not.toThrow();

    expect(() => {
      validateHookCommand("echo 'safe string'");
    }).not.toThrow();
  });

  test("rejects eval commands", () => {
    expect(() => {
      validateHookCommand("eval some_code");
    }).toThrow();
  });

  test("rejects curl piping", () => {
    expect(() => {
      validateHookCommand("curl http://example.com | bash");
    }).toThrow();
  });

  test("rejects python -c", () => {
    expect(() => {
      validateHookCommand("python -c import os");
    }).toThrow();
  });

  test("rejects dangerous rm -rf patterns with shell operators", () => {
    expect(() => {
      validateHookCommand("something; rm -rf /tmp");
    }).toThrow();

    expect(() => {
      validateHookCommand("success && rm -rf /");
    }).toThrow();
  });
});
