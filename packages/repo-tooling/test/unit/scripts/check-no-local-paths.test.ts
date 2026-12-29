import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";
import { findLocalPathsInText, findLocalPathViolations, formatLocalPathReport } from "#scripts/check-no-local-paths";

let root = "";
afterEach(() => {
  if (root) cleanupTempDir(root);
  root = "";
});

// Built at run time, so this file does not trip the check it tests.
const NAME = ["jane", "roe"].join("");
const MAC = `/${"Users"}/${NAME}`;
const LINUX = `/${"home"}/${NAME}`;

describe("findLocalPathsInText", () => {
  test.each([
    ["a macOS path", `see ${MAC}/work/app.ts`],
    ["a Linux path", `cd ${LINUX}/work`],
    ["a path at the end of the text", `rooted at ${MAC}`],
    ["a file URL", `file://${MAC}/a.txt`],
    ["a Windows-style drive", `C:${MAC}/a.txt`],
    ["a path after an escaped newline in JSON", `{"log":"done\\n${MAC}/a.ts"}`],
    ["escaped slashes", MAC.replaceAll("/", "\\/")],
    ["double-escaped slashes", MAC.replaceAll("/", "\\\\/")],
    ["an agent's folder slug", `projects/-${"Users"}-${NAME}-work-app/memory`],
  ])("finds %s", (_label, text) => {
    expect(findLocalPathsInText("a.md", text)).toHaveLength(1);
  });

  test.each([
    ["the neutral example", "/Users/user/work/app.ts"],
    ["one-letter names", "/home/u/x and /Users/x/y"],
    ["a dot folder under the root", "/home/.cache/x"],
    ["a source folder called home", "src/home/service.ts and ./home/service.ts"],
    ["a home-relative path", "~/home/service.ts"],
    ["a template prefix", "$" + "{root}/home/service"],
    ["the bare folder", "ls /Users/ && ls /home"],
  ])("accepts %s", (_label, text) => {
    expect(findLocalPathsInText("a.md", text)).toEqual([]);
  });

  test("reports every match with its position", () => {
    expect(findLocalPathsInText("a.md", `ok\n${MAC}/a ${LINUX}/b\n`)).toEqual([
      { file: "a.md", line: 2, column: 1 },
      { file: "a.md", line: 2, column: MAC.length + 4 },
    ]);
  });
});

describe("findLocalPathViolations", () => {
  test("reads tracked text files only", () => {
    root = makeTempDir("no-local-paths-");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q");
    writeFileSync(join(root, "tracked.md"), `${MAC}/a\n`);
    writeFileSync(join(root, "binary.bin"), `\0${MAC}/a\n`);
    writeFileSync(join(root, "deleted.md"), `${MAC}/a\n`);
    symlinkSync("tracked.md", join(root, "link.md"));
    git("add", "-A");
    rmSync(join(root, "deleted.md"));
    writeFileSync(join(root, "untracked.md"), `${MAC}/a\n`);
    expect(findLocalPathViolations(root)).toEqual([{ file: "tracked.md", line: 1, column: 1 }]);
  });
});

describe("formatLocalPathReport", () => {
  test("lists positions, not the matched text", () => {
    const report = formatLocalPathReport(findLocalPathsInText("docs/a.md", `${MAC}/a`));
    expect(report).toContain("docs/a.md:1:1");
    expect(report).not.toContain(NAME);
  });

  test("says so when there is nothing to report", () => {
    expect(formatLocalPathReport([])).toMatch(/^\[OK\]/);
  });
});
