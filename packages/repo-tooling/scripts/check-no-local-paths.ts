#!/usr/bin/env bun
/**
 * Reject absolute paths into one machine's home folder in tracked files.
 *
 * Such a path works on no other machine. Most come in through generated text: a plan, a report or a
 * captured log that quotes its absolute checkout path.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Account names used in examples and by images. One-letter names are always accepted. */
const PLACEHOLDER_NAMES = new Set([
  "alice",
  "dev",
  "example",
  "global",
  "me",
  "other",
  "project",
  "real",
  "runner",
  "shared",
  "someone",
  "tester",
  "user",
  "username",
  "you",
]);

/**
 * `/Users/<name>` or `/home/<name>`, plain or with JSON-escaped slashes, at the start of a path. The
 * lookbehind skips source folders such as `src/home/x.ts`; the escapes keep a path that follows a
 * `\n` inside a JSON string. The second form is the folder slug some agents derive from a path.
 */
const HOME_PATH =
  /(?:(?<![\w.~$})\]*-])|(?<=\\[nrt]))\\{0,2}\/(?:Users|home)\\{0,2}\/([A-Za-z0-9._-]+)|(?<![A-Za-z0-9])-Users-([A-Za-z0-9._]+)-/g;

export interface LocalPathViolation {
  file: string;
  line: number;
  column: number;
}

function isLocalAccount(raw: string): boolean {
  // A leading dot is a file under the home root, not an account; a trailing dot ends a sentence.
  const name = raw.replace(/\.+$/, "");
  return name.length > 1 && !name.startsWith(".") && !PLACEHOLDER_NAMES.has(name.toLowerCase());
}

export function findLocalPathsInText(file: string, text: string): LocalPathViolation[] {
  return text
    .split("\n")
    .flatMap((content, index) =>
      [...content.matchAll(HOME_PATH)]
        .filter((match) => isLocalAccount(match[1] ?? match[2] ?? ""))
        .map((match) => ({ file, line: index + 1, column: match.index + 1 })),
    );
}

function readTextFile(path: string): string | undefined {
  // A tracked file can be deleted in the working tree, or be a link.
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  const bytes = readFileSync(path);
  return bytes.includes(0) ? undefined : bytes.toString("utf8");
}

export function findLocalPathViolations(repoRoot: string): LocalPathViolation[] {
  const listing = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listing
    .split("\0")
    .filter((file) => file !== "")
    .flatMap((file) => {
      const text = readTextFile(join(repoRoot, file));
      return text === undefined ? [] : findLocalPathsInText(file, text);
    });
}

export function formatLocalPathReport(violations: readonly LocalPathViolation[]): string {
  if (violations.length === 0) return "[OK] No machine-specific home folder paths in tracked files";
  return [
    `[FAIL] ${violations.length} machine-specific home folder path(s) in tracked files`,
    "",
    "They work on no other machine. Write a path relative to the repository, or use",
    "/Users/user/... in an example.",
    "",
    ...violations.map(({ file, line, column }) => `${file}:${line}:${column}`),
  ].join("\n");
}

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const violations = findLocalPathViolations(root);
  process.stdout.write(`${formatLocalPathReport(violations)}\n`);
  process.exitCode = violations.length > 0 ? 1 : 0;
}
