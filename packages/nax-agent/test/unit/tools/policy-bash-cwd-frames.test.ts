/**
 * US-005: gated Bash keeps its cwd frame aligned with the directory changes
 * the shell actually performs — keyword-prefixed (`then cd`), wrapped
 * (`builtin cd`, `command cd`) and `pushd` — and refuses the forms it cannot
 * model (`popd`, `pushd +N`, `command -p`, `command --`) with the escalatable
 * Category A deny. Raw mode must stay fail-open.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BashApprovalMode } from "#src/config/bash-approval";
import type { BashSegment } from "#src/permissions/index";
import { cdTargetsFor } from "#src/tools/bash-cwd";
import { compileToolPolicy } from "#src/tools/index";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";
import { naxOwnedPathsPolicy } from "#test/helpers/nax-owned-paths";

const BASH_SCOPE = { pathFields: [], commandField: "command" } as const;

let root: string;

beforeEach(() => {
  root = makeTempDir("policy-bash-cwd-frames-");
  mkdirSync(join(root, "a"));
});

afterEach(() => {
  cleanupTempDir(root);
});

function policyFor(options?: { bashApproval?: BashApprovalMode }) {
  return compileToolPolicy([{ tool: "Bash", patterns: ["*"] }], root, {
    ...(options?.bashApproval !== undefined ? { bashApproval: options.bashApproval } : {}),
    ownedPaths: naxOwnedPathsPolicy,
  });
}

const check = (policy: ReturnType<typeof policyFor>, command: string) => policy.check("Bash", BASH_SCOPE, { command });

function bashSegment(...words: string[]): BashSegment {
  return { tokens: words.map((text) => ({ text, opaque: false })), redirects: [] };
}

function joinAgainstFrame(candidate: string, cwd: string): string {
  return resolve(cwd, candidate);
}

const UNMODELLED_DIRECTORY_COMMANDS = [
  "popd",
  "pushd +1",
  "pushd -1",
  "pushd -n",
  "command -p cd a",
  "command -- cd a",
];

describe("gated Bash tracks wrapped, pushd and keyword-prefixed directory changes", () => {
  test("AC-1: `builtin cd ..` moves the frame so a later `../` escapes the root", () => {
    const verdict = check(policyFor(), "cd a && builtin cd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("AC-2: `command cd ..` moves the frame so a later `../` escapes the root", () => {
    const verdict = check(policyFor(), "cd a && command cd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("AC-3: `pushd ..` moves the frame so a later `../` escapes the root", () => {
    const verdict = check(policyFor(), "cd a && pushd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("AC-4: keyword-prefixed `then cd ..` moves the frame so a later `../` escapes the root", () => {
    const verdict = check(policyFor(), "cd a && if true; then cd ..; fi; cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("AC-5: `pushd a && cat inner.txt` is allowed with a/inner.txt present", () => {
    writeFileSync(join(root, "a", "inner.txt"), "x");
    const verdict = check(policyFor(), "pushd a && cat inner.txt");
    expect(verdict.allowed).toBe(true);
  });

  test("AC-6: `builtin cd a && cat inner.txt` is allowed with a/inner.txt present", () => {
    writeFileSync(join(root, "a", "inner.txt"), "x");
    const verdict = check(policyFor(), "builtin cd a && cat inner.txt");
    expect(verdict.allowed).toBe(true);
  });

  test("AC-7: `popd` is refused with the escalatable Category A deny", () => {
    const verdict = check(policyFor(), "cd a && popd && cat x.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.escalatable).toBe(true);
    }
  });

  test("AC-11: `pushd +1` after a resolved pushd is refused as unmodelled, not as a breach", () => {
    mkdirSync(join(root, "a", "b"));
    const verdict = check(policyFor(), "cd a && pushd b && pushd +1 && cat ../../x");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.escalatable).toBe(true);
    }
  });

  test("AC-12: `command -v git` only queries the command and stays allowed", () => {
    expect(check(policyFor(), "command -v git").allowed).toBe(true);
  });
});

describe("unmodelled directory-stack forms take the Category A deny", () => {
  test.each(UNMODELLED_DIRECTORY_COMMANDS)("AC-14: `%s` is refused as escalatable, not a breach", (command) => {
    const verdict = check(policyFor(), command);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.escalatable).toBe(true);
    }
  });
});

describe("raw mode keeps unmodelled directory changes fail-open", () => {
  test("AC-8: `pushd .. && ls` matches the raw verdict of `ls` alone", () => {
    const policy = policyFor({ bashApproval: "raw" });
    const lsVerdict = check(policy, "ls");
    expect(lsVerdict.allowed).toBe(true);
    expect(check(policy, "pushd .. && ls").allowed).toBe(lsVerdict.allowed);
  });

  test.each(UNMODELLED_DIRECTORY_COMMANDS)("AC-15: `%s` stays allowed in raw mode", (command) => {
    expect(check(policyFor({ bashApproval: "raw" }), command).allowed).toBe(true);
  });
});

describe("cdTargetsFor resolves the command head before reading a directory target", () => {
  test("AC-9: `popd` is unmodelled", () => {
    const result = cdTargetsFor(bashSegment("popd"), [root], joinAgainstFrame);
    expect(result.kind).toBe("unmodelled");
  });

  test("AC-10: `then cd a` resolves against the frame", () => {
    const result = cdTargetsFor(bashSegment("then", "cd", "a"), [root], joinAgainstFrame);
    expect(result).toEqual({ kind: "resolved", targets: [join(root, "a")] });
  });

  test("AC-13: `command -p cd a` is unmodelled", () => {
    const result = cdTargetsFor(bashSegment("command", "-p", "cd", "a"), [root], joinAgainstFrame);
    expect(result.kind).toBe("unmodelled");
  });
});
