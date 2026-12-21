import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CommandLauncher, LaunchRequest } from "#src/sandbox/index";
import { runExecBranch } from "#src/tools/run-command-exec";
import { assertDefined, cleanupTempDir, makeTempDir } from "#test/helpers/index";

let root: string;
beforeEach(() => {
  root = makeTempDir("exec-flags-");
  mkdirSync(join(root, "packages", "app"), { recursive: true });
});
afterEach(() => cleanupTempDir(root));

const ctx = () => ({ root, resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 2_000_000 });

/** A launcher that records every request and spawns nothing. */
const recordingLauncher = (seen: LaunchRequest[]): CommandLauncher => ({
  state: { kind: "disabled" },
  run: async (req) => {
    seen.push(req);
    return {
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      timedOut: false,
      executed: [],
      sandbox: { backend: "none", wrapped: false },
    };
  },
});

const exec = (launcher: CommandLauncher) => ({
  exec: {
    repoRoot: root,
    packageWorkdir: join(root, "packages", "app"),
    allowScripts: false,
    patterns: ["*"],
    launcher,
  },
});

describe("Exec argv flag screening", () => {
  test("AC-8: grep -i runs, and the launcher receives the argv before any wrapping", async () => {
    const seen: LaunchRequest[] = [];
    const result = await runExecBranch(
      { argv: ["grep", "-i", "foo", "file.txt"] },
      ctx(),
      exec(recordingLauncher(seen)),
    );
    expect(result.isError).toBe(false);
    const request = seen[0];
    assertDefined(request, "launcher request");
    expect(request.spec.kind).toBe("argv");
    if (request.spec.kind !== "argv") throw new Error("expected an argv launch spec");
    expect(request.spec.argv).toEqual(["grep", "-i", "foo", "file.txt"]);
  });

  test("AC-9: npm i -g is refused with the flag named, and never launched", async () => {
    const seen: LaunchRequest[] = [];
    const result = await runExecBranch({ argv: ["npm", "i", "-g", "left-pad"] }, ctx(), exec(recordingLauncher(seen)));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("flag -g is not permitted");
    expect(seen.length).toBe(0);
  });
});
