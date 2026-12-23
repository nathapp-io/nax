import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { _gitDeps, gitCommitTool } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir, testProtectedPaths, withDepsRestore } from "#test/helpers/index";

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) cleanupTempDir(repo);
});
withDepsRestore(_gitDeps);

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: root });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function repoWith(files: Readonly<Record<string, string>>): string {
  const root = makeTempDir("nax-replaced-commit-");
  repos.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@nax.local");
  git(root, "config", "user.name", "Nax Test");
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  git(root, "add", ".");
  git(root, "commit", "-qm", "baseline");
  return root;
}

const commit = (root: string, paths: readonly string[]) =>
  gitCommitTool.run(
    { message: "refactor: replace folder", paths },
    { root, resolvedPaths: [], maxBytes: 4096, maxFileBytes: 1024, protectedPaths: testProtectedPaths() },
  );

/** Every path in HEAD as `<mode> <path>`. */
const headTree = (root: string): string[] =>
  git(root, "ls-tree", "-r", "HEAD")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => `${line.slice(0, 6)} ${line.slice(line.indexOf("\t") + 1)}`);

describe("GitCommit commits a folder that something else replaced", () => {
  const FILES = { "utils/a.ts": "a\n", "utils/deep/b.ts": "b\n", "keep.ts": "keep\n" };

  test.each([
    { name: "the replaced folder", paths: ["utils"] },
    { name: "the whole tree", paths: ["."] },
    { name: "the new file and an old child", paths: ["utils", "utils/a.ts"] },
  ])("by a file, naming $name", async ({ paths }) => {
    const root = repoWith(FILES);
    rmSync(join(root, "utils"), { recursive: true });
    write(root, "utils", "now a file\n");

    const result = await commit(root, paths);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "100644 utils"]);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("by a symlink to a file", async () => {
    const root = repoWith(FILES);
    rmSync(join(root, "utils"), { recursive: true });
    symlinkSync("keep.ts", join(root, "utils"));

    const result = await commit(root, ["utils"]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "120000 utils"]);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("by a symlink to a folder holding the same file names", async () => {
    const root = repoWith({ ...FILES, "real/a.ts": "real\n" });
    rmSync(join(root, "utils"), { recursive: true });
    symlinkSync("real", join(root, "utils"));

    const result = await commit(root, ["utils"]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "100644 real/a.ts", "120000 utils"]);
    expect(git(root, "status", "--porcelain")).toBe("");
  });
});

describe("GitCommit commits a folder with more paths than one command line holds", () => {
  /** Linux refuses any single argument above this, and macOS a whole command line above 1 MiB. */
  const MAX_ARGV_BYTES = 128 * 1024;
  const longName = (index: number): string =>
    `gen/a/fairly/long/folder/name/for/generated/client/code/model-number-${String(index).padStart(5, "0")}.ts`;

  function recordArgvBytes(): number[] {
    const sizes: number[] = [];
    const spawn = _gitDeps.spawn;
    _gitDeps.spawn = ((argv: string[], options: Parameters<typeof spawn>[1]) => {
      sizes.push(argv.reduce((total, arg) => total + Buffer.byteLength(arg) + 1, 0));
      return spawn(argv, options);
    }) as typeof spawn;
    return sizes;
  }

  test("new files are all committed, no command line above the limit", async () => {
    const root = repoWith({ "seed.ts": "seed\n" });
    const names = Array.from({ length: 2_500 }, (_, index) => longName(index));
    for (const name of names) write(root, name, "x\n");
    const sizes = recordArgvBytes();

    const result = await commit(root, ["gen"]);

    expect(result.isError).toBeUndefined();
    expect(git(root, "ls-tree", "-r", "--name-only", "HEAD", "gen").trim().split("\n")).toEqual(names);
    expect(Math.max(...sizes)).toBeLessThan(MAX_ARGV_BYTES);
  });

  test("children of a replaced folder are all removed, no command line above the limit", async () => {
    const names = Array.from({ length: 2_500 }, (_, index) => longName(index));
    const root = repoWith(Object.fromEntries(names.map((name) => [name, "x\n"])));
    rmSync(join(root, "gen"), { recursive: true });
    write(root, "gen", "now a file\n");
    const sizes = recordArgvBytes();

    const result = await commit(root, ["gen"]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 gen"]);
    expect(Math.max(...sizes)).toBeLessThan(MAX_ARGV_BYTES);
  });

  test("a conflicted path git lists once per side is staged once", async () => {
    const names = Array.from({ length: 1_500 }, (_, index) => longName(index));
    const root = repoWith(Object.fromEntries(names.map((name) => [name, "base\n"])));
    const main = git(root, "branch", "--show-current").trim();
    git(root, "checkout", "-qb", "other");
    for (const name of names) write(root, name, "other\n");
    git(root, "commit", "-qam", "other");
    git(root, "checkout", "-q", main);
    for (const name of names) write(root, name, "main\n");
    git(root, "commit", "-qam", "main");
    Bun.spawnSync(["git", "merge", "other"], { cwd: root });
    rmSync(join(root, "gen"), { recursive: true });
    write(root, "seed.ts", "resolved\n");

    const result = await commit(root, ["."]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 seed.ts"]);
  });
});

test("GitCommit tells the model a glob is not a path", () => {
  expect(JSON.stringify(gitCommitTool.inputSchema)).toContain("not a glob pattern");
});
