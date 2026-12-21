/**
 * findPrTemplate — containment and redaction (US-006).
 *
 * A candidate is read only when `lstat` reports a regular file and the
 * candidate's realpath stays inside the workdir. A candidate that fails either
 * rule is skipped in favour of the next one. Content that is returned is
 * redacted.
 *
 * The fixtures build real temp trees so `lstat` and `isInside` see real
 * symlinks; `readText` is a path → content map so a path the implementation
 * should never read still produces content instead of hanging on a FIFO.
 */

import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { withDepsRestore, withTempDir } from "@test/helpers";
import { _templateDeps, type ForgeDeps, findPrTemplate } from "@/forge";

const GITHUB_TEMPLATE = ".github/PULL_REQUEST_TEMPLATE.md";
const GITLAB_TEMPLATE = ".gitlab/merge_request_templates/Default.md";
const ROOT_TEMPLATE = "PULL_REQUEST_TEMPLATE.md";

/** A FIFO is created with the platform's own tool; without it the two FIFO cases skip. */
const mkfifo = Bun.which("mkfifo");
const fifoTest = mkfifo === null ? test.skip : test;

/** Write `text` at `relPath` under `workdir`, creating parent directories. */
function writeCandidate(workdir: string, relPath: string, text: string): void {
  const full = join(workdir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

/**
 * Fakes for a real workdir: `readText` answers from `files` by workdir-relative
 * path and records every path it is asked for.
 */
function makeDeps(workdir: string, files: Record<string, string>, reads: string[]): ForgeDeps {
  return {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readText: async (path: string) => {
      const rel = relative(workdir, path);
      reads.push(rel);
      return files[rel] ?? null;
    },
  };
}

/** A repo directory and a sibling directory that is outside it. */
async function withRepoAndOutside(body: (workdir: string, outside: string) => Promise<void> | void): Promise<void> {
  await withTempDir(async (dir) => {
    const workdir = join(dir, "repo");
    const outside = join(dir, "outside");
    mkdirSync(workdir);
    mkdirSync(outside);
    await body(workdir, outside);
  });
}

/** Create a FIFO at `path`; fails the case when the tool did not create it. */
async function makeFifo(path: string): Promise<void> {
  const created = Bun.spawn([mkfifo ?? "mkfifo", path], { stdout: "ignore", stderr: "pipe" });
  expect(await created.exited).toBe(0);
}

describe("findPrTemplate containment (US-006)", () => {
  withDepsRestore(_templateDeps);

  test("AC-1 returns a regular .github/PULL_REQUEST_TEMPLATE.md from inside the workdir", async () => {
    await withRepoAndOutside(async (workdir) => {
      writeCandidate(workdir, GITHUB_TEMPLATE, "## Summary");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "## Summary" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBe("## Summary");
    });
  });

  test("AC-2 refuses a template symlinked to a file outside the workdir", async () => {
    await withRepoAndOutside(async (workdir, outside) => {
      writeFileSync(join(outside, "secret.md"), "SECRET-CONTENT");
      mkdirSync(join(workdir, ".github"), { recursive: true });
      symlinkSync(join(outside, "secret.md"), join(workdir, GITHUB_TEMPLATE), "file");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "SECRET-CONTENT" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
    });
  });

  test("AC-3 refuses a template that is a symlink even to a file inside the workdir", async () => {
    await withRepoAndOutside(async (workdir) => {
      writeFileSync(join(workdir, "actual.md"), "## Summary");
      mkdirSync(join(workdir, ".github"), { recursive: true });
      symlinkSync(join(workdir, "actual.md"), join(workdir, GITHUB_TEMPLATE), "file");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "## Summary" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
    });
  });

  test("AC-4 refuses a template reached through a .github symlink to a directory outside the workdir", async () => {
    await withRepoAndOutside(async (workdir, outside) => {
      writeFileSync(join(outside, "PULL_REQUEST_TEMPLATE.md"), "SECRET-CONTENT");
      symlinkSync(outside, join(workdir, ".github"), "dir");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "SECRET-CONTENT" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
    });
  });

  test("AC-5 falls through a symlinked candidate to the regular root template", async () => {
    await withRepoAndOutside(async (workdir, outside) => {
      writeFileSync(join(outside, "secret.md"), "SECRET-CONTENT");
      mkdirSync(join(workdir, ".github"), { recursive: true });
      symlinkSync(join(outside, "secret.md"), join(workdir, GITHUB_TEMPLATE), "file");
      writeCandidate(workdir, ROOT_TEMPLATE, "## Root template");
      const reads: string[] = [];
      const deps = makeDeps(
        workdir,
        { [GITHUB_TEMPLATE]: "SECRET-CONTENT", [ROOT_TEMPLATE]: "## Root template" },
        reads,
      );

      expect(await findPrTemplate(workdir, "github", deps)).toBe("## Root template");
    });
  });

  test("AC-6 refuses a template path that is a directory", async () => {
    await withRepoAndOutside(async (workdir) => {
      mkdirSync(join(workdir, GITHUB_TEMPLATE), { recursive: true });
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "should not be read" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
    });
  });

  test("AC-7 does not call readText for a template path that is a directory", async () => {
    await withRepoAndOutside(async (workdir) => {
      mkdirSync(join(workdir, GITHUB_TEMPLATE), { recursive: true });
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "should not be read" }, reads);

      await findPrTemplate(workdir, "github", deps);

      expect(reads).not.toContain(GITHUB_TEMPLATE);
    });
  });

  test("AC-8 redacts a GitHub token-shaped string from returned template content", async () => {
    await withRepoAndOutside(async (workdir) => {
      const token = `ghp_${"a".repeat(36)}`;
      const content = `## Summary\n\n${token}\n`;
      writeCandidate(workdir, GITHUB_TEMPLATE, content);
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: content }, reads);

      const result = await findPrTemplate(workdir, "github", deps);

      expect(result).not.toContain(token);
      expect(result).toBe("## Summary\n\n[REDACTED]\n");
    });
  });

  test("AC-9 refuses a GitLab template that is a symlink", async () => {
    await withRepoAndOutside(async (workdir, outside) => {
      writeFileSync(join(outside, "secret.md"), "SECRET-CONTENT");
      mkdirSync(dirname(join(workdir, GITLAB_TEMPLATE)), { recursive: true });
      symlinkSync(join(outside, "secret.md"), join(workdir, GITLAB_TEMPLATE), "file");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITLAB_TEMPLATE]: "SECRET-CONTENT" }, reads);

      expect(await findPrTemplate(workdir, "gitlab", deps)).toBeNull();
    });
  });

  fifoTest("AC-10 refuses a template path that is a FIFO", async () => {
    await withRepoAndOutside(async (workdir) => {
      mkdirSync(join(workdir, ".github"), { recursive: true });
      await makeFifo(join(workdir, GITHUB_TEMPLATE));
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "should not be read" }, reads);

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
    });
  });

  fifoTest("AC-11 does not call readText for a template path that is a FIFO", async () => {
    await withRepoAndOutside(async (workdir) => {
      mkdirSync(join(workdir, ".github"), { recursive: true });
      await makeFifo(join(workdir, GITHUB_TEMPLATE));
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "should not be read" }, reads);

      await findPrTemplate(workdir, "github", deps);

      expect(reads).not.toContain(GITHUB_TEMPLATE);
    });
  });

  test("measures candidates through the _templateDeps.lstat seam", async () => {
    await withRepoAndOutside(async (workdir) => {
      writeCandidate(workdir, GITHUB_TEMPLATE, "## Summary");
      const reads: string[] = [];
      const deps = makeDeps(workdir, { [GITHUB_TEMPLATE]: "## Summary" }, reads);
      // Report the directory as the candidate's entry: the seam's answer is
      // what decides, not the real regular file on disk.
      _templateDeps.lstat = async () => lstatSync(join(workdir, ".github"));

      expect(await findPrTemplate(workdir, "github", deps)).toBeNull();
      expect(reads).not.toContain(GITHUB_TEMPLATE);
    });
  });
});
