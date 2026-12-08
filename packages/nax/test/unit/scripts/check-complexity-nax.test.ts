import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";
import { deriveStoryWorktreeId, storyWorktreePath } from "@/worktree";

describe("biome.json", () => {
  const REPO = join(import.meta.dir, "..", "..", "..");
  const includes: string[] = JSON.parse(readFileSync(join(REPO, "biome.json"), "utf8")).files.includes;

  // A story worktree carries its own copy of biome.json; unexcluded, Biome finds
  // it as a nested root config and aborts `lint` in the main checkout (#1934).
  // Anchored: a leading `**/` also matches a checkout that itself lives in one (#2631).
  test("excludes nax's own story worktrees", () => {
    const worktree = storyWorktreePath(REPO, deriveStoryWorktreeId("feature", "US-001"));
    const worktreeDir = relative(REPO, worktree).split(sep)[0];

    expect(includes).toContain(`!${worktreeDir}/**`);
  });
});

/**
 * End to end: keep one real-tree baseline check, then exercise ratchet failures
 * against a tiny package with the real script and Biome. Pins CLI exit codes and
 * refusal to raise or overwrite a baseline without repeatedly scanning nax.
 */
describe("check-complexity script", () => {
  const REPO = join(import.meta.dir, "..", "..", "..");
  const SCRIPT = join(REPO, "..", "repo-tooling", "scripts", "check-complexity.ts");
  const BASELINE = join(REPO, "scripts", "baselines", "complexity-baseline.json");
  const PROBE_FILE = "src/probe.ts";
  // Six nested ifs contribute 1 + 2 + 3 + 4 + 5 + 6 = 21, above the strict limit of 20.
  const PROBE_SCORE = 21;
  // The same over-limit function, written twice by the scratch scenario below.
  const PROBE_SOURCE = `export function probe(value: number): number {
  if (value > 0) {
    if (value > 1) {
      if (value > 2) {
        if (value > 3) {
          if (value > 4) {
            if (value > 5) {
              return value;
            }
          }
        }
      }
    }
  }
  return 0;
}
`;
  /** Package-relative path of the scratch file the suite's own fixtures stand in for. */
  const SCRATCH_FILE = "test/tmp/scratch/fixture-1.ts";
  let dir: string;
  let scratchDir: string;

  beforeAll(() => {
    dir = makeTempDir();
    mkdirSync(join(dir, "src"));
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "biome.json"), JSON.stringify({ files: { includes: ["**"] } }));
    writeFileSync(join(dir, PROBE_FILE), PROBE_SOURCE);

    // A package that writes scratch where its own .gitignore says scratch lives, as the suite does:
    // `check-story-workdir-access.test.ts` builds a live TypeScript project under test/tmp/ in
    // `beforeAll` and removes it in `afterAll`.
    scratchDir = makeTempDir();
    mkdirSync(join(scratchDir, "src"));
    mkdirSync(join(scratchDir, "test", "tmp", "scratch"), { recursive: true });
    symlinkSync(join(REPO, "node_modules"), join(scratchDir, "node_modules"), "dir");
    writeFileSync(join(scratchDir, "biome.json"), JSON.stringify({ files: { includes: ["**"] } }));
    writeFileSync(join(scratchDir, ".gitignore"), "test/tmp/\n");
    writeFileSync(join(scratchDir, PROBE_FILE), PROBE_SOURCE);
    writeFileSync(join(scratchDir, SCRATCH_FILE), PROBE_SOURCE);
  });
  afterAll(() => {
    cleanupTempDir(dir);
    cleanupTempDir(scratchDir);
  });

  /** Writes a baseline for the fixture's single over-limit function. */
  function fixture(name: string, value: number): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ byFile: { [PROBE_FILE]: { probe: value } } }));
    return path;
  }

  async function run(packageRoot: string, ...args: string[]) {
    const proc = Bun.spawn(["bun", SCRIPT, `--package=${packageRoot}`, ...args], {
      cwd: packageRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { exitCode: await proc.exited, stdout, stderr };
  }

  // Fixture baselines have unique paths, so the scenarios can run concurrently.
  test.concurrent("passes against a baseline that matches the tree", async () => {
    const result = await run(REPO, `--baseline=${BASELINE}`);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  test.concurrent("fails when a function scores higher than its baseline", async () => {
    const result = await run(dir, `--baseline=${fixture("grown.json", PROBE_SCORE - 1)}`);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ratchet breached");
    expect(result.stderr).toContain(`${PROBE_FILE}: probe ${PROBE_SCORE} (baseline probe ${PROBE_SCORE - 1})`);
  }, 30_000);

  test.concurrent("fails when the baseline is looser than the tree, so the slack cannot be re-spent", async () => {
    const result = await run(dir, `--baseline=${fixture("stale.json", PROBE_SCORE + 1)}`);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("baseline is stale");
  }, 30_000);

  test.concurrent("--update-baseline refuses to raise a baseline and leaves the file untouched", async () => {
    const path = fixture("refuse.json", PROBE_SCORE - 1);
    const before = readFileSync(path, "utf8");

    const result = await run(dir, `--baseline=${path}`, "--update-baseline");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("only ever goes down");
    expect(readFileSync(path, "utf8")).toBe(before);
  }, 30_000);

  test.concurrent("fails when the baseline file is missing", async () => {
    const result = await run(dir, `--baseline=${join(dir, "absent.json")}`);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("missing");
  }, 30_000);

  // The real-tree scenario above runs while other files of the suite are running, and
  // `check-story-workdir-access.test.ts` writes a live TypeScript project into `test/tmp/` and
  // deletes it again inside that window. A scan that reads it measures a tree changing underneath
  // it — a file the glob or Biome listed and then could not open answers `ENOENT` /
  // `internalError/io` on stderr, which is a failed measurement rather than a verdict, and it made
  // that scenario report intermittently. The package's own `.gitignore` says which directories are
  // scratch, so the gate skips them.
  test.concurrent("does not measure the package's gitignored scratch, so a fixture written mid-run is no breach", async () => {
    // The baseline records the tracked probe and nothing else: the scratch copy of the SAME
    // over-limit function is an unbaselined "added file" unless the gate skips it. `src/` still
    // being measured is what keeps this from passing trivially — a skipped `src/probe.ts` would
    // read as a stale baseline and exit 1.
    const path = join(scratchDir, "tracked-only.json");
    writeFileSync(path, JSON.stringify({ byFile: { [PROBE_FILE]: { probe: PROBE_SCORE } } }));

    const result = await run(scratchDir, `--baseline=${path}`);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(SCRATCH_FILE);
  }, 30_000);

  test.concurrent("--init-baseline refuses to overwrite an existing baseline", async () => {
    const path = fixture("existing.json", PROBE_SCORE);
    const before = readFileSync(path, "utf8");

    const result = await run(dir, `--baseline=${path}`, "--init-baseline");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("never overwrites");
    expect(readFileSync(path, "utf8")).toBe(before);
  }, 30_000);
});
