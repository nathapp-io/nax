import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  _gitDeps,
  _resetBuiltinsForTest,
  _resetRegistryForTest,
  buildCommitArgvs,
  GIT_ESCAPE_FLAGS,
  getCodingTool,
  gitCommitTool,
  registerBuiltinCodingTools,
} from "@nathapp/nax-agent/internal";
import { _placeholderDeps } from "#src/sandbox/placeholder-deps";
import {
  cleanupTempDir,
  makeSpawn,
  makeSpawnResult,
  makeTempDir,
  testProtectedPaths,
  withDepsRestore,
  withTimeout,
} from "#test/helpers/index";

/**
 * The deadline on every await in this file that waits for a subprocess.
 *
 * A stalled spawn is the one shape that can hang this file until the runner's own
 * per-test timeout — and a runner timeout prints no assertion message at all (the
 * notice lands AFTER the `(fail)` line), so a gate that hits one can only report
 * "no assertion message captured" with no attribution. Real git in a temp repo
 * answers in milliseconds, so this bound turns a hang into a named failure.
 */
const SUBPROCESS_DEADLINE_MS = 10_000;

/** The bound on the one call under test that is deliberately never answered. */
const HUNG_CHECK_IGNORE_DEADLINE_MS = 5_000;

const repoRoots: string[] = [];

afterEach(() => {
  for (const repo of repoRoots.splice(0)) cleanupTempDir(repo);
});

async function makeRepo(): Promise<string> {
  const repo = makeTempDir("nax-git-commit-");
  repoRoots.push(repo);
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  const run = (args: string[]) =>
    withTimeout(
      _gitDeps.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" }).exited,
      SUBPROCESS_DEADLINE_MS,
      `git ${args.join(" ")} while building the commit fixture`,
    );
  await run(["init", "-q"]);
  await run(["config", "user.email", "test@nax.local"]);
  await run(["config", "user.name", "Nax Test"]);
  return repo;
}

const gitConfig = (repo: string, args: string[]) =>
  withTimeout(
    _gitDeps.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" }).exited,
    SUBPROCESS_DEADLINE_MS,
    `git ${args.join(" ")} while building the commit fixture`,
  );

const toolContext = (root: string) => ({
  root,
  resolvedPaths: [],
  maxBytes: 4096,
  maxFileBytes: 1024,
  protectedPaths: testProtectedPaths(),
});

describe("buildCommitArgvs", () => {
  test("stages the named paths and commits with the message", () => {
    const built = buildCommitArgvs({ message: "feat(US-1): thing", paths: ["src/a.ts"] });
    expect(built).toEqual({
      add: ["add", "--", "src/a.ts"],
      commit: ["-c", "core.hooksPath=/dev/null", "commit", "-m", "feat(US-1): thing"],
    });
  });

  test("supports a multi-line body, which the implementer prompt requires", () => {
    const built = buildCommitArgvs({ message: "feat: x\n\nException (b): contract drift.", paths: ["a.ts"] });
    expect(built).toMatchObject({
      commit: ["-c", "core.hooksPath=/dev/null", "commit", "-m", "feat: x\n\nException (b): contract drift."],
    });
  });

  test("refuses a path that would parse as a flag", () => {
    expect(buildCommitArgvs({ message: "m", paths: ["--git-dir=/etc"] })).toEqual({
      error: 'path "--git-dir=/etc" may not begin with "-"',
    });
  });

  test("refuses an empty message rather than committing an empty subject", () => {
    expect(buildCommitArgvs({ message: "  ", paths: ["a.ts"] })).toEqual({
      error: "message must be a non-empty string",
    });
  });

  test("requires at least one path -- it never stages the whole tree implicitly", () => {
    expect(buildCommitArgvs({ message: "m", paths: [] })).toEqual({ error: "paths must name at least one file" });
  });

  test("AC-9: the commit argv disables every hooks path", () => {
    expect(buildCommitArgvs({ message: "feat: x", paths: ["src/a.ts"] })).toMatchObject({
      commit: ["-c", "core.hooksPath=/dev/null", "commit", "-m", "feat: x"],
    });
  });

  test("the add argv has no escape flag; the commit argv has -c exactly once, at index 0, before the hooks override", () => {
    const built = buildCommitArgvs({ message: "-c core.pager=id", paths: ["a.ts"] });
    if ("error" in built) throw new Error("expected success");
    for (const flag of GIT_ESCAPE_FLAGS) expect(built.add).not.toContain(flag);
    expect(built.commit.filter((element) => element === "-c")).toHaveLength(1);
    expect(built.commit.indexOf("-c")).toBe(0);
    expect(built.commit[1]).toBe("core.hooksPath=/dev/null");
    expect(built.commit.slice(2, 4)).toEqual(["commit", "-m"]);
    expect(built.commit[4]).toBe("-c core.pager=id");
  });

  test("a message that looks like a flag is still a message, never an argv element of its own", () => {
    const built = buildCommitArgvs({ message: "--work-tree=/etc", paths: ["a.ts"] });
    if ("error" in built) throw new Error("expected success");
    expect(built.commit).toEqual(["-c", "core.hooksPath=/dev/null", "commit", "-m", "--work-tree=/etc"]);
    expect(built.commit.indexOf("--work-tree=/etc")).toBe(4);
  });

  test("registers as a builtin", () => {
    _resetRegistryForTest();
    _resetBuiltinsForTest();
    registerBuiltinCodingTools();
    expect(getCodingTool("GitCommit")?.name).toBe("GitCommit");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fix 3: GitCommit must not stage nax-owned run artifacts (NAX_GITIGNORE_ENTRIES)
// ─────────────────────────────────────────────────────────────────────────────

function git(cwd: string, ...args: string[]): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(["git", ...args], { cwd });
  return { stdout: proc.stdout.toString(), stderr: proc.stderr.toString(), exitCode: proc.exitCode ?? -1 };
}

/** True when `relPath` is tracked in the repo's index. */
function isTracked(repo: string, relPath: string): boolean {
  return git(repo, "ls-files", "--error-unmatch", relPath).exitCode === 0;
}

describe("gitCommitTool — nax-owned artifact filtering (Fix 3)", () => {
  test("a normal source path is untouched — pass-through unchanged", async () => {
    const repo = await makeRepo();

    const result = await gitCommitTool.run({ message: "feat: plain commit", paths: ["a.ts"] }, toolContext(repo));

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("commit");
    expect(result.content).not.toContain("Skipped");
    expect(isTracked(repo, "a.ts")).toBe(true);
  });

  test("filters a nax-owned path out of the add argv and never stages it", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    const result = await gitCommitTool.run(
      { message: "feat: commit with a nax artifact mixed in", paths: ["a.ts", ".nax/scratchpad/notes.md"] },
      toolContext(repo),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("commit");
    expect(isTracked(repo, "a.ts")).toBe(true);
    expect(isTracked(repo, ".nax/scratchpad/notes.md")).toBe(false);
  });

  test("the partial case reports which paths were skipped, plainly, in the result", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    const result = await gitCommitTool.run(
      { message: "feat: partial", paths: ["a.ts", ".nax/scratchpad/notes.md"] },
      toolContext(repo),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(".nax/scratchpad/notes.md");
    expect(result.content.toLowerCase()).toContain("skip");
  });

  test("the total case (every path nax-owned) runs no git command and stages nothing", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    const result = await gitCommitTool.run(
      { message: "feat: only nax artifacts", paths: [".nax/scratchpad/notes.md"] },
      toolContext(repo),
    );

    expect(result.isError).toBe(true);
    expect(result.content.toLowerCase()).toContain("nax-owned");
    // No commit happened at all.
    expect(git(repo, "log", "--oneline").stdout.trim()).toBe("");
    // The file was never staged — still untracked, not in the index.
    expect(isTracked(repo, ".nax/scratchpad/notes.md")).toBe(false);
    expect(git(repo, "status", "--porcelain").stdout).toContain("?? .nax/");
  });

  test("does not false-positive on a path that merely looks similar to a nax-owned one", async () => {
    // Guards the substring-matching bug src/worktree/manager.ts already warns
    // about: "packages/app/.nax/scratchpad-backup/x" must not be treated as
    // matched by the "**/.nax/scratchpad/" entry.
    const repo = await makeRepo();
    const lookalikeDir = join(repo, "packages", "app", ".nax", "scratchpad-backup");
    mkdirSync(lookalikeDir, { recursive: true });
    writeFileSync(join(lookalikeDir, "x"), "not actually nax-owned\n");

    const result = await gitCommitTool.run(
      { message: "feat: lookalike path", paths: ["packages/app/.nax/scratchpad-backup/x"] },
      toolContext(repo),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).not.toContain("Skipped");
    expect(isTracked(repo, "packages/app/.nax/scratchpad-backup/x")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Port 6: `ToolRunContext.protectedPaths` is optional, so a runtime built
// without one reaches partitionNaxOwnedPaths with an empty pattern list. An
// empty exclude file makes `check-ignore` exit 1 for EVERY path, which reads as
// "not ignored" — so without the guard below this re-ran the exact silent
// staging incident Critical 1 fixed. Fail closed instead, and confirm with real
// git that nothing was staged.
// ─────────────────────────────────────────────────────────────────────────────

describe("gitCommitTool — an absent protected-paths policy fails closed", () => {
  const ctxWithoutPolicy = (root: string) => ({
    root,
    resolvedPaths: [],
    maxBytes: 4096,
    maxFileBytes: 1024,
  });

  test("refuses every path, loudly, when no ignore patterns were supplied", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    // A plain source file is enough: without the guard this staged it, and the
    // .nax artifact alongside it, as an ordinary successful commit.
    const result = await gitCommitTool.run(
      { message: "feat: no policy", paths: ["a.ts", ".nax/scratchpad/notes.md"] },
      ctxWithoutPolicy(repo),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("no protected-paths ignore patterns");
    // Nothing reached `git add`: no commit, and both paths still untracked.
    expect(git(repo, "log", "--oneline").stdout.trim()).toBe("");
    expect(isTracked(repo, "a.ts")).toBe(false);
    expect(isTracked(repo, ".nax/scratchpad/notes.md")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Critical 1 (code review, post-Fix-3): partitionNaxOwnedPaths was fail-OPEN.
// `exitCode === 1` alone does not mean "not ignored" -- gitWithTimeout collapses
// a hung subprocess to exitCode 1 too, and a fatal git error (128) is neither
// "ignored" nor "not ignored". Either one silently staged a nax-owned path.
// These drive the REAL failure conditions (a real timeout, a real fatal exit),
// not the happy path -- and confirm, with real git afterward, that the file
// was never staged.
// ─────────────────────────────────────────────────────────────────────────────

describe("gitCommitTool — unresolved ignore status fails closed (Critical 1)", () => {
  // `spawn` AND `gitTimeoutMs` are process-wide seams the tests below mutate. Both are
  // restored after every test through the shared helper: a hanging stub or a 50 ms
  // deadline left behind is not a local mistake, it breaks every later test in this
  // process that spawns git — and it does so as an unattributable runner timeout.
  withDepsRestore(_gitDeps);

  test("a check-ignore timeout is not read as 'not ignored' -- the path is refused, loudly, not staged", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    // Real repo setup above already used _gitDeps.spawn; only swap it (and
    // shrink the timeout so the test doesn't wait the real 10s default) for
    // the gitCommitTool.run() call under test.
    _gitDeps.gitTimeoutMs = 50;
    _gitDeps.spawn = makeSpawn(({ cmd }) => {
      if (cmd.includes("check-ignore")) return makeSpawnResult({ hang: true, killResolvesExited: true });
      throw new Error(`unexpected spawn during timeout test: ${cmd.join(" ")}`);
    }).spawn;
    // The fake reports pid 4242: a real group kill would SIGKILL whatever holds
    // that group on this machine. Restored by withDepsRestore above.
    _gitDeps.killProcessGroup = () => true;

    // Bounded: if the SIGKILL path ever stops resolving `exited`, this fails here
    // with a named message instead of stalling the file for the runner's timeout.
    const result = await withTimeout(
      gitCommitTool.run({ message: "feat: timeout case", paths: [".nax/scratchpad/notes.md"] }, toolContext(repo)),
      HUNG_CHECK_IGNORE_DEADLINE_MS,
      "gitCommitTool.run with a check-ignore that never answers",
    );

    // Fail closed: refused, not silently staged as if "not ignored".
    expect(result.isError).toBe(true);
    expect(result.content.toLowerCase()).toContain("timed out");
    expect(result.content).toContain(".nax/scratchpad/notes.md");

    // E2E: `isTracked` spawns git itself, so the real check runs whatever the seam holds.
    expect(isTracked(repo, ".nax/scratchpad/notes.md")).toBe(false);
  });

  test("a fatal check-ignore exit (128) is not read as 'not ignored' -- the path is refused, loudly, not staged", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");

    _gitDeps.spawn = makeSpawn(({ cmd }) => {
      if (cmd.includes("check-ignore")) {
        return makeSpawnResult({ exitCode: 128, stderr: "fatal: not a git repository\n" });
      }
      throw new Error(`unexpected spawn during exit-128 test: ${cmd.join(" ")}`);
    }).spawn;

    const result = await gitCommitTool.run(
      { message: "feat: fatal error case", paths: [".nax/scratchpad/notes.md"] },
      toolContext(repo),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("exited 128");
    expect(result.content).toContain(".nax/scratchpad/notes.md");
    expect(isTracked(repo, ".nax/scratchpad/notes.md")).toBe(false);
  });

  test("an unresolved path is reported distinctly from an ordinary nax-owned skip, in a mixed batch", async () => {
    const repo = await makeRepo();
    const scratchDir = join(repo, ".nax", "scratchpad");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "notes.md"), "scratch note\n");
    writeFileSync(join(scratchDir, "other.md"), "scratch note two\n");

    _gitDeps.spawn = makeSpawn(({ cmd }) => {
      if (cmd.includes("check-ignore")) {
        const target = cmd.at(-1);
        // a.ts: not ignored (kept). notes.md: ignored (skipped). other.md:
        // a fatal git error (unresolved) -- three different paths, three
        // different check-ignore verdicts, in the SAME batch.
        if (target === "a.ts") return makeSpawnResult({ exitCode: 1 });
        if (target === ".nax/scratchpad/notes.md") return makeSpawnResult({ exitCode: 0 });
        return makeSpawnResult({ exitCode: 128, stderr: "fatal: boom\n" });
      }
      // The staged check before commit: a.ts is staged. The owned-path
      // `ls-files --cached` query is successful and has empty output.
      if (cmd.includes("diff") && cmd.includes("--cached")) return makeSpawnResult({ exitCode: 1 });
      // git add / git commit for the one kept path (a.ts).
      return makeSpawnResult({ exitCode: 0 });
    }).spawn;

    const result = await gitCommitTool.run(
      {
        message: "feat: mixed batch",
        paths: ["a.ts", ".nax/scratchpad/notes.md", ".nax/scratchpad/other.md"],
      },
      toolContext(repo),
    );

    expect(result.isError).toBeUndefined();
    // Two distinct notes, not one merged line.
    expect(result.content).toContain("Skipped");
    expect(result.content).toContain(".nax/scratchpad/notes.md");
    expect(result.content).toContain("REFUSED");
    expect(result.content).toContain(".nax/scratchpad/other.md");
    expect(result.content).toContain("exited 128");
  });
});

describe("gitCommitTool — a placeholder is never committed (US-006)", () => {
  withDepsRestore(_placeholderDeps);

  beforeEach(() => {
    // US-004: the mandatory names are a Linux source (bwrap creates the
    // placeholder), so pin the platform instead of inheriting the host's.
    _placeholderDeps.platform = () => "linux";
  });

  test("AC-9: the commit holds notes.md and not the 0444 empty .mcp.json", async () => {
    const repo = await makeRepo();
    const ledgerRoot = makeTempDir("nax-git-commit-ledgers-");
    mkdirSync(join(ledgerRoot, "ledgers"));
    _placeholderDeps.ledgerDir = () => join(ledgerRoot, "ledgers");
    try {
      writeFileSync(join(repo, ".mcp.json"), "");
      chmodSync(join(repo, ".mcp.json"), 0o444);
      writeFileSync(join(repo, "notes.md"), "notes\n");

      const result = await gitCommitTool.run(
        { message: "feat: placeholder beside notes", paths: [".mcp.json", "notes.md"] },
        toolContext(repo),
      );

      expect(result.isError).toBeUndefined();
      expect(git(repo, "log", "-1", "--format=%s").stdout.trim()).toBe("feat: placeholder beside notes");
      // The commit is the repository's root commit (the fixture commits nothing),
      // so list its whole tree rather than a diff against a parent.
      const committed = git(repo, "ls-tree", "-r", "--name-only", "HEAD").stdout.trim();
      expect(committed.split("\n")).toEqual(["notes.md"]);
      expect(isTracked(repo, ".mcp.json")).toBe(false);
      expect(git(repo, "status", "--porcelain").stdout).toContain("?? .mcp.json");
    } finally {
      cleanupTempDir(ledgerRoot);
    }
  });
});

describe("gitCommitTool", () => {
  test("stages the approved paths and returns the commit output", async () => {
    const result = await gitCommitTool.run(
      { message: "feat: commit through tool", paths: ["a.ts"] },
      toolContext(await makeRepo()),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("commit");
  });

  test("returns the git add failure without attempting a commit", async () => {
    const result = await gitCommitTool.run(
      { message: "feat: missing", paths: ["missing.ts"] },
      toolContext(await makeRepo()),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("git add failed:");
  });

  test("#2210: a path with nothing to stage never reaches git commit (it would print status)", async () => {
    const repo = await makeRepo();
    await gitCommitTool.run({ message: "feat: first", paths: ["a.ts"] }, toolContext(repo));

    const again = await gitCommitTool.run({ message: "feat: again", paths: ["a.ts"] }, toolContext(repo));

    expect(again.isError).toBe(true);
    expect(again.content).toBe("git commit not run: nothing is staged");
  });

  test("returns the git commit failure after a successful stage", async () => {
    const repo = await makeRepo();
    await gitConfig(repo, ["config", "commit.gpgsign", "true"]);
    await gitConfig(repo, ["config", "gpg.program", "false"]);
    const result = await gitCommitTool.run({ message: "feat: unsignable", paths: ["a.ts"] }, toolContext(repo));

    expect(result.isError).toBe(true);
    expect(result.content).toContain("git commit failed:");
  });

  describe("US-006: no hook runs from any hooks path", () => {
    const hooksCases = [
      { ac: "AC-10/11", name: "core.hooksPath=.husky pre-commit", hooksPath: ".husky", hook: "pre-commit" },
      { ac: "AC-12/13", name: "default commit-msg", hooksPath: "", hook: "commit-msg" },
      { ac: "AC-14/15", name: "default post-commit", hooksPath: "", hook: "post-commit" },
    ];

    test.each(hooksCases)("$ac: $name creates the commit and leaves no marker", async ({ hooksPath, hook }) => {
      const repo = await makeRepo();
      const hooksDir = hooksPath === "" ? join(repo, ".git", "hooks") : join(repo, hooksPath);
      if (hooksPath !== "") await gitConfig(repo, ["config", "core.hooksPath", hooksPath]);
      mkdirSync(hooksDir, { recursive: true });
      const hookFile = join(hooksDir, hook);
      writeFileSync(hookFile, `#!/bin/sh\ntouch "${join(repo, "marker")}"\n`);
      chmodSync(hookFile, 0o755);

      const result = await gitCommitTool.run({ message: "feat: hooked", paths: ["a.ts"] }, toolContext(repo));

      expect(result.isError).toBeUndefined();
      const log = await withTimeout(
        new Response(
          _gitDeps.spawn(["git", "log", "--format=%s"], { cwd: repo, stdout: "pipe", stderr: "pipe" }).stdout,
        ).text(),
        SUBPROCESS_DEADLINE_MS,
        "git log",
      );
      expect(log.trim()).toBe("feat: hooked");
      expect(existsSync(join(repo, "marker"))).toBe(false);
    });
  });
});
