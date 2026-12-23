import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";

const SCRIPT = join(import.meta.dir, "../../../scripts/check-file-sizes.ts");

function runGate(root: string): { exitCode: number; output: string } {
  const result = Bun.spawnSync([process.execPath, SCRIPT, `--package=${root}`], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

describe("check-file-sizes", () => {
  let root: string;

  function writeLines(rel: string, lines: number): void {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), "x\n".repeat(lines));
  }

  function writeBaseline(byFile: Record<string, number>): void {
    mkdirSync(join(root, "scripts/baselines"), { recursive: true });
    writeFileSync(join(root, "scripts/baselines/file-sizes-baseline.json"), JSON.stringify({ updatedAt: "", byFile }));
  }

  beforeEach(() => {
    root = makeTempDir("nax-file-sizes-");
    writeLines("src/ok.ts", 1);
    writeLines("test/ok.test.ts", 1);
    writeBaseline({});
  });
  afterEach(() => cleanupTempDir(root));

  // L117: the globs read `*.ts` only, so a 1711-line component was never measured.
  test.each([
    ["src/a.ts", 600],
    ["src/a.tsx", 600],
    ["test/a.test.ts", 800],
    ["test/ui/a.test.tsx", 800],
  ])("%s may hold %i lines and not one more", (file, limit) => {
    writeLines(file, limit);
    expect(runGate(root).exitCode).toBe(0);

    writeLines(file, limit + 1);
    const over = runGate(root);
    expect(over.exitCode).toBe(1);
    expect(over.output).toContain(`${file}: ${limit + 1} lines (limit ${limit})`);
  });

  test("a grandfathered .tsx file may keep its size but not grow", () => {
    writeBaseline({ "src/Big.tsx": 700 });
    writeLines("src/Big.tsx", 700);
    expect(runGate(root).exitCode).toBe(0);

    writeLines("src/Big.tsx", 701);
    const grown = runGate(root);
    expect(grown.exitCode).toBe(1);
    expect(grown.output).toContain("src/Big.tsx: 701 lines (was 700, limit 600)");
  });
});
