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
  return { tokens: words.map((text) => ({ text, opaque: false, quoted: false })), redirects: [] };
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

  test("F1: a quoted keyword is a command name, never syntax, so it moves no frame", () => {
    // `'then'` runs a (nonexistent) executable, not the shell keyword, so the
    // later `cd a` is an argument. If it were skipped as a keyword the frame
    // would land on <root>/a/a and `../../secret.txt` would be judged in-root.
    const verdict = check(policyFor(), "cd a && 'then' cd a && cat ../../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("F1: a quoted wrapper is still the builtin, so its cd is tracked", () => {
    // Quotes are removed before command lookup, so `'command'` still runs the
    // builtin; treating every quoted word as an ordinary executable would
    // reopen the M4 bypass.
    const verdict = check(policyFor(), "cd a && 'command' cd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("B3: nested wrapper chains resolve to the wrapped cd", () => {
    for (const command of [
      "cd a && command builtin cd .. && cat ../secret.txt",
      "cd a && builtin command cd .. && cat ../secret.txt",
      "cd a && command command cd .. && cat ../secret.txt",
      "cd a && builtin builtin cd .. && cat ../secret.txt",
    ]) {
      expect(check(policyFor(), command).allowed).toBe(false);
    }
  });

  test("B3: nested wrappers around an in-root cd keep it allowed", () => {
    writeFileSync(join(root, "a", "inner.txt"), "x");
    expect(check(policyFor(), "command builtin cd a && cat inner.txt").allowed).toBe(true);
    expect(check(policyFor(), "builtin command cd a && cat inner.txt").allowed).toBe(true);
  });

  test("B3: an unsupported option at a nested wrapper is refused as escalatable", () => {
    const verdict = check(policyFor(), "cd a && builtin command -p cd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.escalatable).toBe(true);
    }
  });

  test("B3: `builtin --` is the option terminator, so the cd after it is tracked", () => {
    expect(check(policyFor(), "cd a && builtin -- cd .. && cat ../secret.txt").allowed).toBe(false);
    expect(check(policyFor(), "cd a && command builtin -- cd .. && cat ../secret.txt").allowed).toBe(false);
    writeFileSync(join(root, "a", "inner.txt"), "x");
    expect(check(policyFor(), "builtin -- cd a && cat inner.txt").allowed).toBe(true);
    expect(cdTargetsFor(bashSegment("command", "builtin", "--", "cd", "a"), [root], joinAgainstFrame)).toEqual({
      kind: "resolved",
      targets: [join(root, "a")],
    });
  });

  test("B3: an unsupported builtin option is unmodelled at any wrapper depth", () => {
    expect(cdTargetsFor(bashSegment("builtin", "-p", "cd", "a"), [root], joinAgainstFrame)).toEqual({
      kind: "unmodelled",
      text: "-p",
    });
    const verdict = check(policyFor(), "cd a && command builtin -p cd .. && cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.escalatable).toBe(true);
    }
  });

  test("B4: a skipped conditional branch's pipeline does not discard the root frame", () => {
    mkdirSync(join(root, "src"));
    const verdict = check(policyFor(), "if false; then cd src && echo x | cat; fi; cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("B4: a skipped conditional branch's cd does not discard the actual cwd", () => {
    // `if false` skips the branch: the shell stays in the root, so
    // `../secret.txt` is outside the root.
    const verdict = check(policyFor(), "if false; then cd a && echo done; fi; cat ../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("B4: a successful wrapped cd before || leaves the post-|| cwd reachable", () => {
    mkdirSync(join(root, "a", "a"));
    const verdict = check(policyFor(), "cd a && pushd a && builtin cd .. || echo fail; cat ../../secret.txt");
    expect(verdict.allowed).toBe(false);
  });

  test("B4: a cd under && still resolves a relative path from the target frame", () => {
    // The success path of `&&` runs in the target directory; `../secret.txt`
    // resolves inside the root there, and the failure path never reaches cat.
    expect(check(policyFor(), "cd a && cat ../secret.txt").allowed).toBe(true);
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

  test("B3: cdTargetsFor resolves nested wrappers to the wrapped cd", () => {
    for (const words of [
      ["command", "builtin", "cd", "a"],
      ["builtin", "command", "cd", "a"],
      ["command", "command", "cd", "a"],
    ]) {
      expect(cdTargetsFor(bashSegment(...words), [root], joinAgainstFrame)).toEqual({
        kind: "resolved",
        targets: [join(root, "a")],
      });
    }
  });

  test("B3: cdTargetsFor refuses a nested wrapper option as unmodelled", () => {
    expect(cdTargetsFor(bashSegment("builtin", "command", "-p", "cd", "a"), [root], joinAgainstFrame)).toEqual({
      kind: "unmodelled",
      text: "-p",
    });
  });

  test("B2: a definitive later read or flag denial beats the unmodelled cd refusal in escalate mode", () => {
    const policy = policyFor({ bashApproval: "escalate" });
    const read = check(policy, "pushd +1 && cat ../secret.txt");
    expect(read.allowed).toBe(false);
    if (!read.allowed) {
      expect(read.outcome).toBe("denied");
      expect(read.breach).toBe(true);
    }
    const flag = check(policy, "command -p cd a && npm i -g left-pad");
    expect(flag.allowed).toBe(false);
    if (!flag.allowed) {
      expect(flag.outcome).toBe("denied");
      expect(flag.reason).toContain("flag -g is not permitted");
    }
  });

  test("B2: an unmodelled cd with no definitive later violation still escalates", () => {
    const verdict = check(policyFor({ bashApproval: "escalate" }), "pushd +1 && cat x.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.outcome).toBe("ask");
  });

  test("B2: an unmodelled cd whose own redirect escapes the root is a breach, not an escalated ask", () => {
    const verdict = check(policyFor({ bashApproval: "escalate" }), "pushd +1 > ../secret.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.outcome).toBe("denied");
      expect(verdict.breach).toBe(true);
      expect(verdict.reason).toContain("../secret.txt");
    }
  });

  test("B2: an unmodelled cd with an in-root redirect still escalates", () => {
    const verdict = check(policyFor({ bashApproval: "escalate" }), "pushd +1 > inside.txt");
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.outcome).toBe("ask");
  });

  test("F1: a quoted keyword token is not shell syntax", () => {
    const quotedThen: BashSegment = {
      tokens: [
        { text: "then", opaque: false, quoted: true },
        { text: "cd", opaque: false, quoted: false },
        { text: "a", opaque: false, quoted: false },
      ],
      redirects: [],
    };
    expect(cdTargetsFor(quotedThen, [root], joinAgainstFrame)).toEqual({ kind: "not-cd" });
  });
});
