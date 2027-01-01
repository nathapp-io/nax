import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitSpawnEnv } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { _workflowDeps } from "@/workflow/step-context";
import { excludesFor, nameSome, readUntracked, unchangedUntracked } from "@/workflow/untracked";

const origGit = _workflowDeps.git;
const dirs: string[] = [];
afterEach(() => {
  _workflowDeps.git = origGit;
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

function git(dir: string, ...args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitSpawnEnv() });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${proc.exitCode}`);
}

function write(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

function repo(): string {
  const dir = makeTempDir("wf-untracked-");
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  write(dir, "a.txt", "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "seed");
  return dir;
}

describe("readUntracked", () => {
  test("names untracked files only, verbatim, without nax's own", async () => {
    const dir = repo();
    write(dir, "a.txt", "changed\n");
    write(dir, 'lit/b [x]/né "q".txt', "x");
    write(dir, ".nax/features/f/prd.json", "{}");
    write(dir, ".nax-probe", "x");
    expect([...(await readUntracked(dir)).keys()]).toEqual(['lit/b [x]/né "q".txt']);
  });

  test("names files from the repo root when the project is a package in it", async () => {
    const dir = repo();
    write(dir, "packages/a/kept.txt", "x");
    write(dir, "top.txt", "x");
    expect([...(await readUntracked(join(dir, "packages/a"))).keys()].toSorted()).toEqual([
      "packages/a/kept.txt",
      "top.txt",
    ]);
  });

  test("throws when git cannot read the tree", async () => {
    _workflowDeps.git = async () => ({ stdout: "", stderr: "not a repository", exitCode: 128 });
    await expect(readUntracked("/repo")).rejects.toThrow("not a repository");
  });
});

describe("unchangedUntracked", () => {
  test("keeps a file that stayed as it was; drops one edited, staged, deleted or new", async () => {
    const dir = repo();
    for (const name of ["same.txt", "edited.txt", "staged.txt", "deleted.txt"]) write(dir, name, "x\n");
    const before = await readUntracked(dir);
    appendFileSync(join(dir, "edited.txt"), "more\n");
    git(dir, "add", "staged.txt");
    git(dir, "clean", "-fq", "deleted.txt");
    write(dir, "new.txt", "x\n");
    expect(unchangedUntracked(before, await readUntracked(dir))).toEqual(["same.txt"]);
  });
});

describe("excludesFor", () => {
  test("a directory stands for its files only when nothing else in it is uncommitted", () => {
    const leaveOut = ["test/tmp/a/x", "test/tmp/a/y", "test/tmp/b/z", "src/old.txt", "loose.txt"];
    const uncommitted = [...leaveOut, "test/new.test.ts", "src/a.ts"];
    expect(excludesFor(leaveOut, uncommitted)).toEqual(["test/tmp", "src/old.txt", "loose.txt"]);
  });

  test("gives up when git could not take them all", () => {
    const loose = Array.from({ length: 1001 }, (_, i) => `f${i}`);
    expect(excludesFor(loose.slice(1), loose)).toHaveLength(1000);
    expect(excludesFor(loose, loose)).toBeUndefined();
  });
});

describe("nameSome", () => {
  test("a name cannot break out of its code span", () => {
    expect(nameSome(["a`@b\nc"])).toBe("`a'@b c`");
  });

  test("names every path up to the limit, then counts the rest", () => {
    expect(nameSome(["a", "b"])).toBe("`a`, `b`");
    expect(nameSome(["a", "b", "c", "d", "e", "f", "g"])).toBe("`a`, `b`, `c`, `d`, `e` (+2 more)");
  });
});
