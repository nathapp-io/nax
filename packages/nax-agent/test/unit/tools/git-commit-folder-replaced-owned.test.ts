/** A folder that held a submodule or a nax run file, replaced by a file or a symlink. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitCommitTool } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir, testProtectedPaths } from "#test/helpers/index";

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) cleanupTempDir(repo);
});

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: root });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function initRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@nax.local");
  git(root, "config", "user.name", "Nax Test");
}

function commitAll(root: string): void {
  git(root, "add", "-f", ".");
  git(root, "commit", "-qm", "baseline");
}

const commit = (root: string, paths: readonly string[]) =>
  gitCommitTool.run(
    { message: "refactor: replace folder", paths },
    { root, resolvedPaths: [], maxBytes: 4096, maxFileBytes: 1024, protectedPaths: testProtectedPaths() },
  );

const headTree = (root: string): string[] =>
  git(root, "ls-tree", "-r", "HEAD")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => `${line.slice(0, 6)} ${line.slice(line.indexOf("\t") + 1)}`);

/** A repository whose `vendor/` holds a plain file and a submodule. */
function repoWithSubmodule(): string {
  const root = makeTempDir("nax-replaced-submodule-");
  repos.push(root);
  initRepo(root);
  write(root, "keep.ts", "keep\n");
  write(root, "vendor/a.ts", "a\n");
  initRepo(join(root, "vendor/sub"));
  write(root, "vendor/sub/s.ts", "s\n");
  commitAll(join(root, "vendor/sub"));
  commitAll(root);
  return root;
}

describe("GitCommit commits a folder holding a submodule that something else replaced", () => {
  test("by a symlink to the moved folder, without running git inside the submodule", async () => {
    const root = repoWithSubmodule();
    const moved = makeTempDir("nax-moved-vendor-");
    repos.push(moved);
    renameSync(join(root, "vendor"), join(moved, "vendor"));
    symlinkSync(join(moved, "vendor"), join(root, "vendor"));
    // A filter the submodule's own config names: it runs only if git looks inside (#2210).
    const marker = join(moved, "filter-ran");
    const sub = join(moved, "vendor/sub");
    git(sub, "config", "filter.x.clean", `touch ${marker}; cat`);
    write(sub, ".gitattributes", "* filter=x\n");
    write(sub, "s.ts", "changed\n");

    const result = await commit(root, ["vendor"]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "120000 vendor"]);
    expect(existsSync(marker)).toBe(false);
  });

  test("by a symlink, when the commit names only an unrelated file", async () => {
    const root = repoWithSubmodule();
    const moved = makeTempDir("nax-moved-vendor-");
    repos.push(moved);
    renameSync(join(root, "vendor"), join(moved, "vendor"));
    symlinkSync(join(moved, "vendor"), join(root, "vendor"));
    write(root, "keep.ts", "changed\n");

    const result = await commit(root, ["keep.ts"]);

    expect(result.isError).toBeUndefined();
    expect(git(root, "show", "--name-only", "--format=", "HEAD").trim()).toBe("keep.ts");
  });

  test("by a file", async () => {
    const root = repoWithSubmodule();
    rmSync(join(root, "vendor"), { recursive: true });
    write(root, "vendor", "now a file\n");

    const result = await commit(root, ["."]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "100644 vendor"]);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  test("where the submodule itself became a symlink", async () => {
    const root = repoWithSubmodule();
    rmSync(join(root, "vendor/sub"), { recursive: true });
    symlinkSync("a.ts", join(root, "vendor/sub"));

    const result = await commit(root, ["vendor"]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 keep.ts", "100644 vendor/a.ts", "120000 vendor/sub"]);
  });

  test("a path that matches nothing is still refused, with nothing staged", async () => {
    const root = repoWithSubmodule();
    rmSync(join(root, "vendor"), { recursive: true });
    symlinkSync("keep.ts", join(root, "vendor"));

    const result = await commit(root, ["vendor", "missing.ts"]);

    expect(result.isError).toBe(true);
    expect(git(root, "diff", "--cached", "--name-only")).toBe("");
  });
});

describe("GitCommit commits a folder holding a submodule that is still there", () => {
  test("a moved HEAD is recorded, without running git inside the submodule", async () => {
    const root = repoWithSubmodule();
    const sub = join(root, "vendor/sub");
    git(sub, "commit", "-q", "--allow-empty", "-m", "next");
    const head = git(sub, "rev-parse", "HEAD").trim();
    const marker = join(root, ".git/filter-ran");
    git(sub, "config", "filter.x.clean", `touch ${marker}; cat`);
    write(sub, ".gitattributes", "* filter=x\n");
    write(sub, "s.ts", "changed\n");

    const result = await commit(root, ["vendor"]);

    expect(result.isError).toBeUndefined();
    expect(git(root, "ls-tree", "HEAD", "vendor/sub")).toContain(head);
    expect(existsSync(marker)).toBe(false);
  });

  test("one that is not checked out stays as it was", async () => {
    const root = repoWithSubmodule();
    const before = git(root, "ls-tree", "HEAD", "vendor/sub");
    rmSync(join(root, "vendor/sub"), { recursive: true });
    mkdirSync(join(root, "vendor/sub"));
    write(root, "vendor/a.ts", "changed\n");

    const result = await commit(root, ["vendor"]);

    expect(result.isError).toBeUndefined();
    expect(git(root, "ls-tree", "HEAD", "vendor/sub")).toBe(before);
  });
});

describe("GitCommit and a tracked nax run file under a replaced folder", () => {
  const RUN_FILE = ".nax/scratchpad/note.md";

  function repoWithRunFile(): string {
    const root = makeTempDir("nax-replaced-owned-");
    repos.push(root);
    initRepo(root);
    write(root, "keep.ts", "keep\n");
    write(root, RUN_FILE, "note\n");
    commitAll(root);
    return root;
  }

  test("the commit removes the file, so the result does not call it skipped", async () => {
    const root = repoWithRunFile();
    rmSync(join(root, ".nax/scratchpad"), { recursive: true });
    write(root, ".nax/scratchpad", "now a file\n");

    const result = await commit(root, ["."]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toEqual(["100644 .nax/scratchpad", "100644 keep.ts"]);
    expect(result.content).not.toContain("Skipped");
  });

  test("an unchanged file that was only touched is not called skipped", async () => {
    const root = repoWithRunFile();
    utimesSync(join(root, RUN_FILE), 1, 1);
    write(root, "keep.ts", "changed\n");

    const result = await commit(root, ["."]);

    expect(result.isError).toBeUndefined();
    expect(result.content).not.toContain("Skipped");
  });

  test("a file whose replaced folder is not part of the commit is still skipped", async () => {
    const root = repoWithRunFile();
    rmSync(join(root, ".nax/scratchpad"), { recursive: true });
    write(root, ".nax/scratchpad", "now a file\n");
    write(root, ".gitignore", "/.nax/scratchpad\n");

    const result = await commit(root, ["."]);

    expect(result.isError).toBeUndefined();
    expect(headTree(root)).toContain(`100644 ${RUN_FILE}`);
    expect(result.content).toContain(`Skipped 1 nax-owned run artifact(s) -- not staged: ${RUN_FILE}`);
  });
});
