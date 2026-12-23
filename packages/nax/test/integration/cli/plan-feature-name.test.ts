import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";

let projectDir: string;
let globalDir: string;
let previousGlobalDir: string | undefined;

beforeEach(() => {
  projectDir = realpathSync(makeTempDir("nax-plan-feature-name-"));
  globalDir = realpathSync(makeTempDir("nax-plan-feature-name-global-"));
  previousGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
});

afterEach(() => {
  if (previousGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = previousGlobalDir;
  cleanupTempDir(projectDir);
  cleanupTempDir(globalDir);
});

async function runPlan(cwd = projectDir) {
  const entrypoint = join(process.cwd(), "bin", "nax.ts");
  const proc = Bun.spawn(["bun", entrypoint, "plan", "-f", "../x", "--from", "spec.md"], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NAX_GLOBAL_CONFIG_DIR: globalDir },
    signal: AbortSignal.timeout(10_000),
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("nax plan feature-name validation", () => {
  test("AC-1/2/3: rejects traversal before creating a feature directory", async () => {
    mkdirSync(join(projectDir, ".nax"), { recursive: true });
    const { exitCode, stderr } = await runPlan();

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Invalid feature name:");
    expect(existsSync(join(projectDir, ".nax", "x"))).toBe(false);
    expect(existsSync(join(projectDir, "x"))).toBe(false);
  }, 60_000);

  test("AC-4: rejects traversal before checking whether the project is initialized", async () => {
    const { exitCode, stderr } = await runPlan();

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Invalid feature name:");
    expect(stderr).not.toContain("nax not initialized");
  }, 60_000);
});
