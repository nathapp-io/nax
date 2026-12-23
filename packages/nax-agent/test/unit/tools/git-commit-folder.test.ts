import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _gitDeps, gitCommitTool } from "@nathapp/nax-agent/internal";
import {
  cleanupTempDir,
  makeSpawn,
  makeSpawnResult,
  makeTempDir,
  testProtectedPaths,
  withDepsRestore,
} from "#test/helpers/index";

const repos: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) cleanupTempDir(repo);
});
withDepsRestore(_gitDeps);

async function repoWithSource(): Promise<string> {
  const root = makeTempDir("nax-folder-commit-");
  repos.push(root);
  const run = async (...args: string[]) => {
    const proc = _gitDeps.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const result = await proc.exited;
    if (result !== 0) throw new Error(`git ${args.join(" ")} failed`);
  };
  await run("init", "-q");
  await run("config", "user.email", "test@nax.local");
  await run("config", "user.name", "Nax Test");
  mkdirSync(join(root, "pkg"), { recursive: true });
  writeFileSync(join(root, "pkg", "a.ts"), "export const a = 1;\n");
  return root;
}

const ctx = (root: string) => ({
  root,
  resolvedPaths: [],
  maxBytes: 4096,
  maxFileBytes: 1024,
  protectedPaths: testProtectedPaths(),
});
const git = (root: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd: root });
  return { stdout: p.stdout.toString(), exitCode: p.exitCode };
};
const scratch = (root: string, name = "n.md") => {
  const path = join(root, "pkg", ".nax", "scratchpad", name);
  mkdirSync(join(root, "pkg", ".nax", "scratchpad"), { recursive: true });
  writeFileSync(path, "run artifact\n");
  return path;
};
const commit = (root: string, paths: string[]) =>
  gitCommitTool.run({ message: "feat: folder commit", paths }, ctx(root));

describe("GitCommit named folders leave out nax-owned files (US-005)", () => {
  test("AC-1/2: commits source, excludes and names an unignored run file", async () => {
    const root = await repoWithSource();
    scratch(root);
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBeUndefined();
    const tree = git(root, "ls-tree", "-r", "--name-only", "HEAD").stdout;
    expect(tree).toContain("pkg/a.ts");
    expect(tree).not.toContain("scratchpad/n.md");
    expect(result.content).toContain("pkg/.nax/scratchpad/n.md");
    expect(result.content).toContain("Skipped");
  });

  test("AC-3: root path does not commit a root scratchpad artifact", async () => {
    const root = await repoWithSource();
    mkdirSync(join(root, ".nax", "scratchpad"), { recursive: true });
    writeFileSync(join(root, ".nax", "scratchpad", "n.md"), "run artifact\n");
    const result = await commit(root, ["."]);
    expect(result.isError).toBeUndefined();
    const tree = git(root, "ls-tree", "-r", "--name-only", "HEAD").stdout;
    expect(tree).toContain("pkg/a.ts");
    expect(tree).not.toContain(".nax/scratchpad/n.md");
  });

  test("AC-4/5: ignored run files need no skipped note", async () => {
    const root = await repoWithSource();
    scratch(root);
    writeFileSync(join(root, ".gitignore"), "**/.nax/scratchpad/\n");
    const realSpawn = _gitDeps.spawn;
    const calls: (readonly string[])[] = [];
    _gitDeps.spawn = (cmd, options) => {
      calls.push(cmd);
      return realSpawn(cmd, options);
    };
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBeUndefined();
    expect(git(root, "ls-tree", "-r", "--name-only", "HEAD").stdout).toContain("pkg/a.ts");
    expect(result.content).not.toContain("Skipped");
    expect(calls.some((args) => args.includes("--exclude-standard"))).toBe(true);
    expect(
      calls.some((args) => args.includes("--ignored") && args.some((arg) => arg.startsWith("--exclude-from="))),
    ).toBe(true);
  });

  test("AC-6: modified tracked nax-owned file is excluded", async () => {
    const root = await repoWithSource();
    const path = scratch(root);
    git(root, "add", "pkg");
    git(root, "commit", "-m", "baseline");
    writeFileSync(path, "modified artifact\n");
    writeFileSync(join(root, "pkg", "a.ts"), "export const a = 2;\n");
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBeUndefined();
    expect(git(root, "show", "HEAD:pkg/.nax/scratchpad/n.md").stdout).toBe("run artifact\n");
  });

  test("AC-7: literal pathspec excludes a non-ASCII path with pathspec metacharacters", async () => {
    const root = await repoWithSource();
    const artifact = "pkg/.nax/scratchpad/né [x].md";
    scratch(root, "né [x].md");
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBeUndefined();
    const tree = git(root, "ls-tree", "-rz", "--name-only", "HEAD");
    expect(tree.exitCode).toBe(0);
    const names = tree.stdout.split("\0").filter((name) => name !== "");
    expect(names).toContain("pkg/a.ts");
    expect(names).not.toContain(artifact);
  });

  test("AC-8: only nax-owned folder changes return nothing-staged error and name the file", async () => {
    const root = await repoWithSource();
    git(root, "add", "pkg/a.ts");
    git(root, "commit", "-m", "baseline");
    scratch(root);
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("pkg/.nax/scratchpad/n.md");
    expect(result.content).toContain("nothing is staged");
    expect(git(root, "log", "-1", "--format=%s").stdout.trim()).toBe("baseline");
  });

  test("AC-9: changed-file listing failure never stages", async () => {
    const root = await repoWithSource();
    const calls: string[][] = [];
    _gitDeps.spawn = makeSpawn(({ cmd }) => {
      calls.push(cmd);
      if (cmd.includes("check-ignore")) return makeSpawnResult({ exitCode: 1 });
      if (cmd.includes("ls-files") && cmd.includes("--modified")) {
        return makeSpawnResult({ exitCode: 128, stderr: "fatal" });
      }
      if (cmd.includes("ls-files")) return makeSpawnResult({ exitCode: 0 });
      return makeSpawnResult({ exitCode: 0 });
    }).spawn;
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBe(true);
    expect(calls.some((args) => args.includes("add"))).toBe(false);
  });

  test("AC-10: owned-file listing timeout never stages", async () => {
    const root = await repoWithSource();
    const calls: string[][] = [];
    _gitDeps.spawn = makeSpawn(({ cmd }) => {
      calls.push(cmd);
      if (cmd.includes("check-ignore")) return makeSpawnResult({ exitCode: 1 });
      if (cmd.includes("ls-files") && cmd.includes("--ignored"))
        return makeSpawnResult({ hang: true, killResolvesExited: true });
      if (cmd.includes("ls-files")) return makeSpawnResult({ exitCode: 0, stdout: "pkg/a.ts\\0" });
      return makeSpawnResult({ exitCode: 0 });
    }).spawn;
    _gitDeps.gitTimeoutMs = 20;
    _gitDeps.killProcessGroup = () => true;
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBe(true);
    expect(calls.some((args) => args.includes("add"))).toBe(false);
  });

  test("AC-11: deleted tracked source path stays in staged changes", async () => {
    const root = await repoWithSource();
    writeFileSync(join(root, ".gitignore"), "**/.nax/scratchpad/\n");
    const first = await commit(root, ["pkg"]);
    expect(first.isError).toBeUndefined();
    const source = join(root, "pkg", "a.ts");
    expect(existsSync(source)).toBe(true);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(source);
    const result = await commit(root, ["pkg"]);
    expect(result.isError).toBeUndefined();
    expect(git(root, "ls-tree", "-r", "--name-only", "HEAD").stdout).not.toContain("pkg/a.ts");
  });

  test("B2: a tracked file replaced by a directory stages the deletion without its owned descendant", async () => {
    const root = await repoWithSource();
    writeFileSync(join(root, "pkg", "swap"), "tracked file\n");
    git(root, "add", "pkg/swap");
    git(root, "commit", "-m", "baseline");
    const { rmSync } = await import("node:fs");
    rmSync(join(root, "pkg", "swap"));
    mkdirSync(join(root, "pkg", "swap", ".nax", "scratchpad"), { recursive: true });
    writeFileSync(join(root, "pkg", "swap", "keep.ts"), "export const keep = 1;\n");
    const artifact = join(root, "pkg", "swap", ".nax", "scratchpad", "n.md");
    writeFileSync(artifact, "run artifact\n");

    const result = await commit(root, ["pkg"]);

    expect(result.isError).toBeUndefined();
    const tree = git(root, "ls-tree", "-rz", "--name-only", "HEAD");
    expect(tree.exitCode).toBe(0);
    const names = tree.stdout.split("\0").filter((name) => name !== "");
    expect(names).toContain("pkg/a.ts");
    expect(names).toContain("pkg/swap/keep.ts");
    expect(names).not.toContain("pkg/swap");
    expect(names).not.toContain("pkg/swap/.nax/scratchpad/n.md");
    expect(result.content).toContain("pkg/swap/.nax/scratchpad/n.md");
    expect(git(root, "status", "--porcelain").stdout).toContain("?? pkg/swap/.nax/");
  });

  test("B6: a mixed request with a nonexistent path is refused before anything is staged", async () => {
    const root = await repoWithSource();

    const result = await commit(root, ["pkg/a.ts", "pkg/missing.ts"]);

    expect(result.isError).toBe(true);
    expect(result.content).toContain("pkg/missing.ts");
    expect(result.content).toContain("git add failed:");
    expect(git(root, "log", "--oneline").stdout.trim()).toBe("");
    expect(git(root, "diff", "--cached", "--name-only").stdout.trim()).toBe("");
  });

  test("a nax-owned file created after enumeration is not staged or committed", async () => {
    const root = await repoWithSource();
    const realSpawn = _gitDeps.spawn;
    let injected = false;
    _gitDeps.spawn = (cmd, options) => {
      if (!injected && cmd.includes("add") && !cmd.includes("update-index")) {
        injected = true;
        scratch(root, "late.md");
      }
      return realSpawn(cmd, options);
    };
    const result = await commit(root, ["pkg"]);
    expect(injected).toBe(true);
    expect(result.isError).toBeUndefined();
    const tree = git(root, "ls-tree", "-rz", "--name-only", "HEAD");
    expect(tree.exitCode).toBe(0);
    const names = tree.stdout.split("\0").filter((name) => name !== "");
    expect(names).toContain("pkg/a.ts");
    expect(names).not.toContain("pkg/.nax/scratchpad/late.md");
  });
});
