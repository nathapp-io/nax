/**
 * US-002 — `nax run --pr-base <branch>` → `cliOverrides.workflow.prBase`, composed
 * with the existing `--publish` mapping.
 *
 * The mapping lives in `src/cli/run-workflow-overrides.ts` for the same reason as
 * `run-publish-override.ts`: `bin/` is a CLI entry point with no unit test of its own
 * and `../../` imports are banned, so a mapping that lived inline there could not be
 * tested at all.
 *
 * What matters for the operator:
 * - neither flag was passed     → no override at all, so every configured `workflow`
 *                                 key stays in force (AC-1);
 * - `--pr-base` alone           → only `workflow.prBase`, no `publish` key, so a
 *                                 configured `workflow.publish` is untouched (AC-2);
 * - both flags                  → one merged `workflow` block (AC-3);
 * - an invalid value            → a refusal naming the offending value, so nothing
 *                                 loads or starts (AC-4, AC-5, AC-10);
 * - a valid value               → the CLI layer replaces `prBase` and keeps every
 *                                 sibling `workflow` key (AC-11).
 *
 * The AC id is the test-name prefix.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { resolvePublishCliOverride } from "@/cli/run-publish-override";
import { resolveWorkflowCliOverrides } from "@/cli/run-workflow-overrides";
import { loadConfig } from "@/config";

/** The refusal the flag prints, as the operator reads it. */
function prBaseRefusal(value: string): string {
  return `nax run --pr-base must be a branch name: letters, digits, ".", "_", "/" or "-", not starting with "-" or "/", not ending with "/" or ".lock", without ".." or "//", and not HEAD (got "${value}")`;
}

describe("resolveWorkflowCliOverrides (US-002)", () => {
  test("AC-1 neither flag yields no override at all", () => {
    expect(resolveWorkflowCliOverrides({})).toBeUndefined();
  });

  test("AC-2 --pr-base alone becomes the only workflow key", () => {
    const result = resolveWorkflowCliOverrides({ prBase: "dev" });

    expect(result).toEqual({ workflow: { prBase: "dev" } });
    if (result === undefined || "error" in result) throw new Error("expected a workflow override");
    expect(Object.keys(result.workflow)).toEqual(["prBase"]);
  });

  test("AC-3 --pr-base composes with --publish into one workflow block", () => {
    expect(resolveWorkflowCliOverrides({ publish: "push", prBase: "dev" })).toEqual({
      workflow: { publish: "push", prBase: "dev" },
    });
  });

  test("AC-3 --publish alone still yields only the publish key", () => {
    expect(resolveWorkflowCliOverrides({ publish: "none" })).toEqual({ workflow: { publish: "none" } });
  });

  test("AC-4 an empty value is refused, naming the empty value", () => {
    expect(resolveWorkflowCliOverrides({ prBase: "" })).toEqual({ error: prBaseRefusal("") });
  });

  test("AC-5 the --publish error wins when both flags are invalid", () => {
    expect(resolveWorkflowCliOverrides({ publish: "bogus", prBase: "-x" })).toEqual(resolvePublishCliOverride("bogus"));
  });

  test("a second invalid shape — a leading slash — is refused with its own text", () => {
    expect(resolveWorkflowCliOverrides({ prBase: "/main" })).toEqual({ error: prBaseRefusal("/main") });
  });
});

describe("resolveWorkflowCliOverrides → loadConfig's CLI layer (US-002)", () => {
  let tempDir: string;
  let originalGlobalDir: string | undefined;

  beforeEach(() => {
    tempDir = makeTempDir("nax-run-pr-base-");
    mkdirSync(join(tempDir, ".nax"), { recursive: true });
    originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = join(tempDir, ".global-nax");
  });

  afterEach(() => {
    if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
    cleanupTempDir(tempDir);
  });

  test("AC-11 the override replaces only workflow.prBase, keeping maxFixRounds", async () => {
    await Bun.write(
      join(tempDir, ".nax", "config.json"),
      JSON.stringify({ workflow: { prBase: "main", maxFixRounds: 2 } }),
    );
    const override = resolveWorkflowCliOverrides({ prBase: "dev" });
    expect(override).toEqual({ workflow: { prBase: "dev" } });
    if (override === undefined || "error" in override) throw new Error("expected a workflow override");

    const config = await loadConfig(tempDir, { workflow: override.workflow });

    expect(config.workflow?.prBase).toBe("dev");
    expect(config.workflow?.maxFixRounds).toBe(2);
  });
});

interface SpawnResult {
  readonly code: number;
  readonly stderr: string;
}

/** Spawn the real entry point, as `spawnNax` does in `test/unit/cli/run-publish-override.test.ts`. */
async function spawnNax(args: readonly string[], globalConfigDir: string): Promise<SpawnResult> {
  const proc = Bun.spawn(["bun", "bin/nax.ts", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, NAX_GLOBAL_CONFIG_DIR: globalConfigDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, , stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stderr };
}

/** A cold start of bin/nax.ts takes ~1s; under full-suite load it exceeded bun's 5s default (PR #2570). */
const CLI_PROCESS_TIMEOUT_MS = 30_000;

describe("nax run --pr-base at the process boundary (US-002)", () => {
  let tempDir: string;
  let projectDir: string;

  beforeEach(() => {
    tempDir = makeTempDir("nax-run-pr-base-cli-");
    projectDir = join(tempDir, "project");
    mkdirSync(join(projectDir, ".nax"), { recursive: true });
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test(
    "AC-10 --pr-base -x exits 1 with the refusal on stderr and starts nothing",
    async () => {
      const { code, stderr } = await spawnNax(["run", "-f", "f1", "-d", projectDir, "--pr-base", "-x"], tempDir);

      expect(code).toBe(1);
      expect(stderr).toContain(prBaseRefusal("-x"));
    },
    CLI_PROCESS_TIMEOUT_MS,
  );
});
