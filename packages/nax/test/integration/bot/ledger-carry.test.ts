import { afterEach, describe, expect, mock, test } from "bun:test";
import { lstat, mkdir, symlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { makeBotFixEnv, makeLogger, withTempDir } from "@test/helpers";
import { ledgerPath } from "@/advisor";
import type { BotFixEnv, BotFixState } from "@/bot";
import { botGit } from "@/bot/git";
import { _ledgerCarryDeps, ledgerStep } from "@/bot/ledger-carry";
import { PROJECT_FEATURES_DIR } from "@/config";

const original = { ..._ledgerCarryDeps };
afterEach(() => Object.assign(_ledgerCarryDeps, original));

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await botGit(args, cwd);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
}

describe("ledgerStep", () => {
  test.each([false, true])("AC-15: failed real commit leaves clean worktree (ledger absent=%s)", async (absent) => {
    await withTempDir(async (root) => {
      const repo = join(root, "main");
      const worktree = join(root, "pr");
      await Bun.write(join(repo, "README.md"), "fixture");
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      if (!absent) await Bun.write(ledgerPath(repo, "f"), "old\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "PR head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["worktree", "add", "--detach", worktree, headSha]);
      await Bun.write(ledgerPath(repo, "f"), "old\nnew\n");
      await git(repo, ["add", "-f", "."]);
      await git(repo, ["commit", "-m", "main ledger"]);
      const mainHead = await git(repo, ["rev-parse", "HEAD"]);
      const logger = makeLogger();
      let commits = 0;
      _ledgerCarryDeps.getLogger = () => logger;
      _ledgerCarryDeps.runGit = async (args, cwd) => {
        if (args[0] === "commit") {
          commits++;
          return { exitCode: 1, stdout: "", stderr: "commit wrapper exits 1" };
        }
        return botGit(args, cwd);
      };
      const base = makeBotFixEnv();
      const result = await ledgerStep(
        {
          ...base,
          repoRoot: repo,
          info: { ...base.info, headSha },
          checkout: { ...base.checkout, worktree, changedFiles: [`${PROJECT_FEATURES_DIR}/f/prd.json`] },
        },
        { step: "push", timings: {} },
      );
      expect(commits).toBe(1);
      expect(result).toEqual({ patch: {}, exit: "skip" });
      expect(await git(worktree, ["status", "--porcelain"])).toBe("");
      expect(await git(worktree, ["rev-parse", "HEAD"])).toBe(headSha);
      expect(await git(repo, ["rev-parse", "HEAD"])).toBe(mainHead);
      expect(logger.calls).toContainEqual(expect.objectContaining({ message: "Advisor ledger not carried" }));
    });
  });

  test("AC-9–10: a divergent PR ledger gains main's missing lines with no not-carried warn", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "main");
      const worktree = join(root, "pr");
      await Bun.write(join(repo, "README.md"), "fixture");
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await Bun.write(ledgerPath(repo, "f"), "old\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "PR head"]);
      await git(repo, ["worktree", "add", "--detach", worktree, "HEAD"]);
      // The PR's own audit line, which main never gains.
      await Bun.write(ledgerPath(worktree, "f"), "old\npr only\n");
      await git(worktree, ["add", "-f", "."]);
      await git(worktree, ["commit", "-m", "pr ledger"]);
      const headSha = await git(worktree, ["rev-parse", "HEAD"]);
      // Main's newer audit entry, committed after the PR branched.
      await Bun.write(ledgerPath(repo, "f"), "old\nnew\n");
      await git(repo, ["add", "-f", "."]);
      await git(repo, ["commit", "-m", "main ledger"]);
      const logger = makeLogger();
      _ledgerCarryDeps.getLogger = () => logger;
      const base = makeBotFixEnv();
      const result = await ledgerStep(
        {
          ...base,
          repoRoot: repo,
          info: { ...base.info, headSha },
          checkout: { ...base.checkout, worktree, changedFiles: [`${PROJECT_FEATURES_DIR}/f/prd.json`] },
        },
        { step: "push", timings: {} },
      );
      const rel = relative(worktree, ledgerPath(worktree, "f"));
      // The PR's lines in place, then only the line main holds that the PR lacked.
      expect(result).toMatchObject({ patch: { ledgerCarried: true } });
      expect((await botGit(["show", `HEAD:${rel}`], worktree)).stdout).toBe("old\npr only\nnew\n");
      expect(await Bun.file(ledgerPath(worktree, "f")).text()).toBe("old\npr only\nnew\n");
      expect(await git(worktree, ["status", "--porcelain"])).toBe("");
      expect(logger.calls).not.toContainEqual(
        expect.objectContaining({ message: "Main checkout ledger does not extend the PR's; not carried" }),
      );
    });
  });
});

describe("ledgerStep link safety", () => {
  interface Fixture {
    readonly repo: string;
    readonly worktree: string;
    readonly env: BotFixEnv;
  }

  const state: BotFixState = { step: "push", timings: {} };

  async function fixture(root: string): Promise<Fixture> {
    const repo = join(root, "main");
    const worktree = join(root, "pr");
    await Bun.write(join(repo, "README.md"), "fixture");
    await git(repo, ["init", "-b", "main"]);
    await git(repo, ["config", "user.email", "test@example.com"]);
    await git(repo, ["config", "user.name", "Test"]);
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "PR head"]);
    const headSha = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["worktree", "add", "--detach", worktree, headSha]);
    const base = makeBotFixEnv();
    return {
      repo,
      worktree,
      env: {
        ...base,
        repoRoot: repo,
        info: { ...base.info, headSha },
        checkout: { ...base.checkout, worktree, changedFiles: [`${PROJECT_FEATURES_DIR}/f/prd.json`] },
      },
    };
  }

  test("AC-8: a ledger file that is a symbolic link to an outside file is left alone", async () => {
    await withTempDir(async (root) => {
      const { repo, worktree, env } = await fixture(root);
      const outside = join(root, "outside.jsonl");
      await Bun.write(outside, "outside\n");
      await mkdir(join(worktree, PROJECT_FEATURES_DIR, "f"), { recursive: true });
      await symlink(outside, ledgerPath(worktree, "f"));
      await Bun.write(ledgerPath(repo, "f"), "old\nnew\n");
      const logger = makeLogger();
      _ledgerCarryDeps.getLogger = () => logger;
      const result = await ledgerStep(env, state);
      expect(await Bun.file(outside).text()).toBe("outside\n");
      expect(result.patch).not.toHaveProperty("ledgerCarried");
      expect(logger.calls.filter((call) => call.level === "warn")).toHaveLength(1);
    });
  });

  test("AC-9: a feature folder that is a symbolic link to an outside folder gains no ledger", async () => {
    await withTempDir(async (root) => {
      const { repo, worktree, env } = await fixture(root);
      const outsideDir = join(root, "outside-feature");
      await mkdir(outsideDir, { recursive: true });
      await mkdir(join(worktree, PROJECT_FEATURES_DIR), { recursive: true });
      await symlink(outsideDir, join(worktree, PROJECT_FEATURES_DIR, "f"));
      await Bun.write(ledgerPath(repo, "f"), "old\nnew\n");
      const logger = makeLogger();
      _ledgerCarryDeps.getLogger = () => logger;
      const writeText = mock(original.writeText);
      _ledgerCarryDeps.writeText = writeText;
      const result = await ledgerStep(env, state);
      const created = await lstat(join(outsideDir, "decisions.jsonl")).then(
        () => true,
        () => false,
      );
      expect(writeText).not.toHaveBeenCalled();
      expect(created).toBe(false);
      expect(result.patch).not.toHaveProperty("ledgerCarried");
      expect(logger.calls.filter((call) => call.level === "warn")).toHaveLength(1);
    });
  });

  test("AC-15: a worktree with the feature folder but no ledger gains main's ledger as a regular file", async () => {
    await withTempDir(async (root) => {
      const { repo, worktree, env } = await fixture(root);
      await mkdir(join(worktree, PROJECT_FEATURES_DIR, "f"), { recursive: true });
      await Bun.write(ledgerPath(repo, "f"), "old\nnew\n");
      await git(repo, ["add", "-f", "."]);
      await git(repo, ["commit", "-m", "main ledger"]);
      const logger = makeLogger();
      _ledgerCarryDeps.getLogger = () => logger;
      const measured: string[] = [];
      const realLstat = original.lstat;
      _ledgerCarryDeps.lstat = async (path: string) => {
        measured.push(path);
        return realLstat(path);
      };
      const result = await ledgerStep(env, state);
      const path = ledgerPath(worktree, "f");
      const info = await lstat(path);
      expect(measured).toContain(path);
      expect(info.isFile()).toBe(true);
      expect(info.isSymbolicLink()).toBe(false);
      expect(await Bun.file(path).text()).toBe("old\nnew\n");
      expect(result.patch).toHaveProperty("ledgerCarried", true);
      expect(logger.calls.filter((call) => call.level === "warn")).toEqual([]);
    });
  });
});
