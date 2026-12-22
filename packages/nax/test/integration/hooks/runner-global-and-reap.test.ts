/**
 * US-002 — the lifecycle hook runner against real files and real children.
 *
 * Three concerns, all discovered by a run that failed on unvalidated input or
 * on a hook that did not clean up after itself:
 *  - a global hooks.json whose `hooks` is missing or not a plain object must not
 *    throw inside `fireHook` before the project branch (M18);
 *  - a hook that exits on its own must not leave its process group running (L74);
 *  - each stream is captured through the bounded head-and-tail window (M17).
 *
 * Hooks run argv-mode (no shell), so every case here drives a script file.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { executeHook, fireHook, loadHooksConfig } from "@/hooks/runner";
import type { HookContext } from "@/hooks/types";
import { markTrusted } from "@/trust";

const ctx: HookContext = { event: "on-start", feature: "us-002" };

/** A pid probe: signal 0 asks whether the process exists without signalling it. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("loadHooksConfig — normalising the global hooks map (US-002)", () => {
  let projectDir = "";
  let globalDir = "";

  afterEach(() => {
    cleanupTempDir(projectDir);
    cleanupTempDir(globalDir);
  });

  /** Fresh project + global dirs, with `globalJson` as the global hooks.json. */
  function prepare(globalJson: string): void {
    projectDir = makeTempDir();
    globalDir = makeTempDir();
    writeFileSync(join(globalDir, "hooks.json"), globalJson);
  }

  test("US-002 AC-1: a global file with no hooks key yields an empty _global.hooks", async () => {
    prepare('{ "agent": {} }');

    const config = await loadHooksConfig(projectDir, globalDir);

    expect(config._global?.hooks).toEqual({});
  });

  test("US-002 AC-2: a null global hooks map yields an empty _global.hooks", async () => {
    prepare('{ "hooks": null }');

    const config = await loadHooksConfig(projectDir, globalDir);

    expect(config._global?.hooks).toEqual({});
  });

  test("US-002 AC-3: an array global hooks map yields an empty _global.hooks", async () => {
    prepare('{ "hooks": [] }');

    const config = await loadHooksConfig(projectDir, globalDir);

    expect(config._global?.hooks).toEqual({});
  });

  test("US-002 AC-4: a global file that is not an object yields { hooks: {} }", async () => {
    prepare("[]");

    const config = await loadHooksConfig(projectDir, globalDir);

    expect(config._global).toEqual({ hooks: {} });
  });

  test("US-002 AC-5: a global file without hooks still lets the project hook fire", async () => {
    prepare('{ "agent": {} }');
    const marker = join(projectDir, "project-hook-ran");
    writeFileSync(
      join(projectDir, "hooks.json"),
      JSON.stringify({ hooks: { "on-start": { command: `touch '${marker}'` } } }),
    );
    markTrusted(projectDir);

    const config = await loadHooksConfig(projectDir, globalDir);
    await fireHook(config, "on-start", ctx, projectDir);

    expect(await Bun.file(marker).exists()).toBe(true);
  });
});

describe("executeHook — the group a normally exited hook leaves behind (US-002)", () => {
  let dir = "";
  const strays: number[] = [];

  afterEach(() => {
    // Only a child a failed case left alive is still listed: it must not outlive this file.
    for (const pid of strays.splice(0)) {
      if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone: the case these tests expect.
      }
    }
    cleanupTempDir(dir);
  });

  test("US-002 AC-7: a background child the hook started is gone once executeHook returns", async () => {
    dir = makeTempDir();
    const pidFile = join(dir, "child.pid");
    const script = join(dir, "background.sh");
    writeFileSync(script, `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nexit 0\n`);
    chmodSync(script, 0o755);

    const result = await executeHook({ command: `'${script}'` }, ctx, dir);

    const childPid = Number((await Bun.file(pidFile).text()).trim());
    expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
    strays.push(childPid);
    expect(result.success).toBe(true);
    expect(isAlive(childPid)).toBe(false);
  }, 20_000);
});

describe("executeHook — output is captured in a bounded window (US-002)", () => {
  let dir = "";

  afterEach(() => cleanupTempDir(dir));

  /** Write a JS hook script: deterministic bulk output without a shell. */
  function writeProducer(name: string, body: string): string {
    const script = join(dir, name);
    writeFileSync(script, body);
    return script;
  }

  test("US-002 AC-10: a 3,000,000-character stream is cut with a dropped marker", async () => {
    dir = makeTempDir();
    const script = writeProducer("flood.js", 'process.stdout.write("a".repeat(3000000));\nprocess.exitCode = 1;\n');

    const result = await executeHook({ command: `'${process.execPath}' '${script}'`, timeout: 15_000 }, ctx, dir);

    expect(result.success).toBe(false);
    expect(result.output).toContain("characters of output dropped");
    expect(result.output.length).toBeLessThan(2_200_000);
  }, 20_000);

  test("US-002 AC-12: a stream past the window keeps head, dropped count and tail", async () => {
    dir = makeTempDir();
    const script = writeProducer(
      "window.js",
      'process.stdout.write("H".repeat(262144) + "x".repeat(1000000) + "T".repeat(786432));\n',
    );

    const result = await executeHook({ command: `'${process.execPath}' '${script}'`, timeout: 15_000 }, ctx, dir);

    expect(result.success).toBe(true);
    expect(result.output).toBe(
      `${"H".repeat(262_144)}\n[nax] 1000000 characters of output dropped\n${"T".repeat(786_432)}`,
    );
  }, 20_000);
});
