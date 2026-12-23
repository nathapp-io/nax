/**
 * US-005 — which changed files a review session's tool calls actually showed the model.
 *
 * The branch reviewer self-reports `inspectedFiles`; a `Read` or a `git diff` that ran and returned a
 * whole result is the same evidence, observed rather than claimed.
 *
 * `toolReadPaths` is pure: no I/O, no config, no ordering surprises — it turns a list of
 * already-recorded calls into repo-relative paths. The one block that drives the production pair
 * (a real `Read` through the coding-tool runtime producing the records this module reads) exists
 * because a synthetic fixture cannot prove the runtime states a cut the tool made itself.
 */
import { describe, expect, test } from "bun:test";
import {
  compileToolPolicy,
  createCodingToolRuntime,
  registerBuiltinCodingTools,
  type ToolCallRecord,
} from "@nathapp/nax-agent";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { normalizeReviewPath } from "@/operations";
import { TOOL_READ_CREDIT_MAX_BYTES, toolReadPaths } from "@/workflow/review-tool-reads";

const AT = "2026-01-01T00:00:00.000Z";

/** A successful, whole-result call of `tool` with `input`. */
function call(tool: string, input: Record<string, unknown>, overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return { tool, outcome: "ok", input, resultBytes: 120, at: AT, truncated: false, ...overrides };
}

function read(path: string, overrides?: Partial<ToolCallRecord>): ToolCallRecord {
  return call("Read", { path }, overrides);
}

describe("toolReadPaths — Read", () => {
  test("credits the path of a whole-file read (AC-1)", () => {
    expect(toolReadPaths([read("src/a.ts")], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a denied read credits nothing (AC-2)", () => {
    expect(toolReadPaths([read("src/a.ts", { outcome: "denied" })], "/repo")).toEqual([]);
  });

  test("a repo-absolute read credits its repo-relative path (AC-3)", () => {
    expect(toolReadPaths([read("/repo/src/a.ts")], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a read outside the repository credits nothing (AC-4)", () => {
    expect(toolReadPaths([read("/other/x.ts")], "/repo")).toEqual([]);
  });

  test("a read with a line limit credits nothing — it saw a slice (AC-18)", () => {
    expect(toolReadPaths([call("Read", { path: "src/a.ts", limit: 120 })], "/repo")).toEqual([]);
  });

  test("a read with an offset credits nothing — a ranged read did not show the whole file (AC-19)", () => {
    expect(toolReadPaths([call("Read", { path: "src/a.ts", offset: 40 })], "/repo")).toEqual([]);
  });
});

describe("toolReadPaths — Git", () => {
  test("credits every path a diff names (AC-5)", () => {
    const git = call("Git", { subcommand: "diff", refs: ["s..HEAD"], paths: ["src/a.ts", "src/b.ts"] });
    expect(toolReadPaths([git], "/repo")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("a name-only diff shows no content, so it credits nothing (AC-6)", () => {
    expect(toolReadPaths([call("Git", { subcommand: "diff", nameOnly: true, paths: ["src/a.ts"] })], "/repo")).toEqual(
      [],
    );
  });
});

describe("toolReadPaths — Bash", () => {
  test("credits the paths a git diff lists after -- (AC-7)", () => {
    const bash = call("Bash", { command: "git diff s..HEAD -- src/a.ts src/b.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("carries a cd across segments and accepts rtk git diff (AC-8)", () => {
    const bash = call("Bash", {
      command: "cd apps/api; B=abc; rtk git diff $B..HEAD -- src/x.ts prisma/schema.prisma",
    });
    expect(toolReadPaths([bash], "/repo")).toEqual(["apps/api/src/x.ts", "apps/api/prisma/schema.prisma"]);
  });

  test("a name-only diff credits nothing (AC-9)", () => {
    expect(toolReadPaths([call("Bash", { command: "git diff --name-only s..HEAD -- src/a.ts" })], "/repo")).toEqual([]);
  });

  test("a pipe truncates the segment, not the credit (AC-10)", () => {
    expect(toolReadPaths([call("Bash", { command: "git diff s..HEAD -- src/a.ts | head -150" })], "/repo")).toEqual([
      "src/a.ts",
    ]);
  });

  test("a glob or a variable is not a path, so it credits nothing (AC-11)", () => {
    expect(toolReadPaths([call("Bash", { command: "git diff s..HEAD -- 'src/*.ts' $F" })], "/repo")).toEqual([]);
  });

  test("a command that shows no diff credits nothing (AC-12)", () => {
    expect(toolReadPaths([call("Bash", { command: "cat src/a.ts" })], "/repo")).toEqual([]);
  });

  test("quoted paths are unquoted before they are credited (AC-14)", () => {
    const bash = call("Bash", { command: `git diff s..HEAD -- 'src/a.ts' "src/b.ts"` });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("a word whose quote never closes is dropped", () => {
    const bash = call("Bash", { command: "git diff s..HEAD -- 'src/a.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual([]);
  });
});

describe("toolReadPaths — Bash diff flags and redirects (US-004)", () => {
  test("a numstat diff prints counts, not content, so it credits nothing (US-004 AC-1)", () => {
    const bash = call("Bash", { command: "git diff --numstat -- src/a.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual([]);
  });

  test.each([
    "--shortstat",
    "--summary",
    "--raw",
    "--dirstat",
    "--check",
    "-q",
    "--quiet",
    "-s",
    "--no-patch",
    "--output=out.txt",
  ])("a %s diff prints no file content, so it credits nothing (US-004 AC-2)", (flag) => {
    const bash = call("Bash", { command: `git diff ${flag} -- src/a.ts` });
    expect(toolReadPaths([bash], "/repo")).toEqual([]);
  });

  test("an unknown flag fails closed — the credit cannot be established (US-004 AC-3)", () => {
    const bash = call("Bash", { command: "git diff --frobnicate -- src/a.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual([]);
  });

  test("an allow-listed flag still credits the pathspec (US-004 AC-4)", () => {
    const bash = call("Bash", { command: "git diff --cached -- src/a.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a revision plus allow-listed flags with values still credits the pathspec (US-004 AC-5)", () => {
    const bash = call("Bash", { command: "git diff -U10 --no-color --word-diff=plain main...HEAD -- src/a.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test.each([
    "--staged",
    "--patch",
    "-p",
    "-u",
    "--color",
    "--color=always",
    "--no-ext-diff",
    "--unified=3",
    "-U10",
    "--ignore-all-space",
    "-w",
    "--ignore-space-change",
    "-b",
    "--ignore-blank-lines",
    "--no-renames",
    "--find-renames",
    "--find-renames=50%",
    "-M",
    "-M90",
    "-M50%",
    "--minimal",
    "--patience",
    "--histogram",
    "--diff-algorithm=histogram",
    "--word-diff",
    "--word-diff=porcelain",
    "--full-index",
    "--no-prefix",
    "-R",
    "--text",
    "-a",
    "--function-context",
    "-W",
    "--merge-base",
  ])("every CONTENT_DIFF_FLAGS entry keeps the credit: %s", (flag) => {
    const bash = call("Bash", { command: `git diff ${flag} -- src/a.ts` });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test.each(["2\\>", "'2>'"])("a literal revision %s cannot consume a contentless flag", (revision) => {
    const command = `git diff ${revision} --numstat -- src/a.ts`;
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual([]);
  });

  test.each(["2>\\>errors", "2>'>errors'", "02>/dev/null", "002>>errors"])(
    "a stderr redirect %s neither consumes stdout nor contributes a path",
    (redirect) => {
      const command = `git diff -- src/a.ts ${redirect}`;
      expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual(["src/a.ts"]);
    },
  );

  test.each(['"src/b;c.ts"', "'src/b|c.ts'", '"src/b&&c.ts"', "'src/b\nc.ts'", "src/b\\;c.ts", "\\\n"])(
    "a quoted separator or continuation in %s cannot hide the stdout redirect",
    (word) => {
      const command = `git diff HEAD -- src/a.ts ${word} >/dev/null`;
      expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual([]);
    },
  );

  test("joins continued words and only cuts at unquoted pipes and segment boundaries", () => {
    const command = 'git diff -- "src/a\\\n;b.ts" src/c\\|d.ts | head; git diff -- src/e.ts';
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual(["src/a;b.ts", "src/c|d.ts", "src/e.ts"]);
  });

  test.each(["> /dev/null", ">/dev/null", ">> out.txt", "1>out.txt", "01>/dev/null", "001>>out", "&>out.txt"])(
    "a stdout redirect discards the diff, so '%s' credits nothing (US-004 AC-6)",
    (redirect) => {
      const bash = call("Bash", { command: `git diff -- src/a.ts ${redirect}` });
      expect(toolReadPaths([bash], "/repo")).toEqual([]);
    },
  );

  test.each([">|", ">\\\n|", ">\\\n\\\n|"])("stderr clobber %s cannot hide a later stdout redirect", (operator) => {
    const command = `git diff HEAD -- src/a.ts 2${operator}/dev/null`;
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual(["src/a.ts"]);
    expect(toolReadPaths([call("Bash", { command: `${command} >/dev/null` })], "/repo")).toEqual([]);
  });

  test("a stderr-only redirect is not a path and leaves the credit (US-004 AC-7)", () => {
    const bash = call("Bash", { command: "git diff -- src/a.ts 2>/dev/null" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a 2>&1 redirect is not a path and leaves the credit (US-004 AC-8)", () => {
    const bash = call("Bash", { command: "git diff -- src/a.ts 2>&1" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a bare 2> drops its target word too, so only the real pathspec is credited (US-004 AC-9)", () => {
    const bash = call("Bash", { command: "git diff -- src/a.ts 2> src/b.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a contentless segment does not affect the segment after it (US-004 AC-10)", () => {
    const bash = call("Bash", { command: "git diff --numstat -- src/a.ts; git diff -- src/b.ts" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/b.ts"]);
  });

  test.each([
    'git diff -- "src/a.ts">/dev/null',
    "git diff -- src/a.ts src/b.ts>/dev/null",
    "git diff -- src/a.ts>/dev/null",
    "git diff -- src/a.ts>/dev/null | head -50",
  ])("a stdout redirect glued to a path word still discards the diff: %s (B2)", (command) => {
    // Shell syntax puts the operator straight after the path it follows, and a
    // quoted word can end at the `>`. A whitespace split cannot see that, so the
    // path was credited for a diff the model never saw.
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual([]);
  });

  test.each([
    ["git diff -- src/a.ts 2>err.log"],
    ["git diff -- src/a.ts 2>/dev/null | head -50"],
    ["git diff -- src/a.ts 2>&1"],
  ])("a stderr-only redirect still leaves the pathspec's credit: %s (B2)", (command) => {
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual(["src/a.ts"]);
  });

  test("an unquoted digit run is a file descriptor only at the start of a word (B2)", () => {
    // Shell semantics: `"src/a.ts"2>/dev/null` is the word `src/a.ts2` followed by
    // a stdout redirect, so the diff never reaches the model. `2>`, where the
    // word is the digits alone, is stderr only and keeps the credit.
    const glued = call("Bash", { command: 'git diff -- "src/a.ts"2>/dev/null' });
    expect(toolReadPaths([glued], "/repo")).toEqual([]);
    const stderrOnly = call("Bash", { command: "git diff -- src/a.ts 2>/dev/null" });
    expect(toolReadPaths([stderrOnly], "/repo")).toEqual(["src/a.ts"]);
  });

  test("a quoted span keeps its literal text, and a quoted `>` is not an operator (B2)", () => {
    // The quote closes and the word continues: `"src"` + `/a.ts` is one word.
    const joined = call("Bash", { command: 'git diff -- "src"/a.ts' });
    expect(toolReadPaths([joined], "/repo")).toEqual(["src/a.ts"]);

    // A `>` inside quotes is a character of the name, not a redirection.
    const literal = call("Bash", { command: "git diff -- 'src/a.ts 2>/dev/null'" });
    expect(toolReadPaths([literal], "/repo")).toEqual(["src/a.ts 2>/dev/null"]);
  });

  test.each([
    "git diff -- src/a.ts 2>2>/dev/null",
    "git diff -- src/a.ts 2>2>>/dev/null",
    "git diff -- src/a.ts >2>/dev/null",
  ])("a redirect target the scanner has not consumed yet is not the next redirect's fd: %s (B2)", (command) => {
    // `2>2>/dev/null` writes stderr to the file named `2` and THEN sends stdout to
    // /dev/null, so the diff never reaches the model. Reading the `2` as the second
    // operator's file descriptor turned it into a stderr-only redirect and credited
    // the pathspec anyway.
    expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual([]);
  });

  test("a digits-only target of a stderr redirect is that target, not a path (B2)", () => {
    // The fail-closed direction pinned as well: `2>2` is stderr to the file `2` and
    // nothing else, so the diff still reached the model and the pathspec is credited.
    const bash = call("Bash", { command: "git diff -- src/a.ts 2>2" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts"]);
  });

  test.each(['git diff -- src/a.ts src/b\\".ts > /dev/null', 'git diff -- src/a.ts src/b\\".ts>/dev/null'])(
    "a backslash-escaped quote opens no quote, so the stdout redirect still discards: %s (B4)",
    (command) => {
      // Shell reads `src/b\".ts` as the single word `src/b".ts`; the `"` is text, not a
      // string opener. Treating it as one swallowed the `> /dev/null` into an
      // unterminated quote and credited a diff whose output went to /dev/null.
      expect(toolReadPaths([call("Bash", { command })], "/repo")).toEqual([]);
    },
  );

  test("a backslash inside double quotes escapes the closing quote rather than ending the string (B4)", () => {
    // `"src/a\".ts"` is one quoted word `src/a".ts`; the redirect after it still
    // discards, and the quoted word is not read as two.
    const discarded = call("Bash", { command: 'git diff -- "src/a\\".ts" > /dev/null' });
    expect(toolReadPaths([discarded], "/repo")).toEqual([]);
    const kept = call("Bash", { command: 'git diff -- "src/a\\".ts"' });
    expect(toolReadPaths([kept], "/repo")).toEqual(['src/a".ts']);
  });

  test("a backslash before an ordinary character inside double quotes stays literal (B4)", () => {
    // Inside double quotes a backslash escapes only `"`, `\`, `$` and a backtick;
    // before any other character it is itself the text, so the word keeps it.
    const kept = call("Bash", { command: 'git diff -- "src/a\\.ts"' });
    expect(toolReadPaths([kept], "/repo")).toEqual(["src/a\\.ts"]);
  });

  test("a trailing backslash is one literal character and opens nothing (B4)", () => {
    // Nothing follows to escape, so it cannot become the start of a quoted span.
    const bash = call("Bash", { command: "git diff -- src/a.ts\\" });
    expect(toolReadPaths([bash], "/repo")).toEqual(["src/a.ts\\"]);
  });
});

describe("toolReadPaths — shell separators and cd (US-004)", () => {
  const paths = (command: string, root = "/repo") => toolReadPaths([call("Bash", { command })], root);

  test.each([
    ["git diff -- src/a.ts # src/b.ts", ["src/a.ts"]],
    ["git diff -- src/a.ts # note\ngit diff -- src/b.ts", ["src/a.ts", "src/b.ts"]],
    ["git diff -- src/a#b.ts", ["src/a#b.ts"]],
    ["git diff -- src/a.ts & cat src/b.ts", ["src/a.ts"]],
    ["git diff -- src/a.ts 2>&1", ["src/a.ts"]],
    ["git diff -- src/a.ts &> out.txt", []],
    ["cd packages && cd nax && git diff -- src/a.ts", ["packages/nax/src/a.ts"]],
    ["cd pkg && cd .. && git diff -- a.ts", ["a.ts"]],
    ["cd sub & git diff -- src/a.ts", ["src/a.ts"]],
    ["cd pkg && cd /repo && git diff -- src/a.ts", ["src/a.ts"]],
    ["cd && git diff -- a.ts", []],
    ["cd - && git diff -- a.ts", []],
    ["cd ~/x && git diff -- a.ts", []],
    ["cd $DIR && git diff -- a.ts", []],
    ["cd - && git diff -- /repo/a.ts", ["a.ts"]],
    ["cd pkg || exit 1; git diff -- src/a.ts", ["pkg/src/a.ts"]],
    ["git diff -- a.ts || git diff -- b.ts", ["a.ts"]],
    ["true || cd x; git diff -- a.ts", ["a.ts"]],
    ["cd / && git diff -- a.ts", []],
  ])("credits expected paths for %s", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });

  test("a quoted or escaped separator and comment marker stays ordinary text", () => {
    expect(paths("git diff -- 'src/a&b.ts' src/a\\#b.ts src/a\\|b.ts")).toEqual([
      "src/a&b.ts",
      "src/a#b.ts",
      "src/a|b.ts",
    ]);
  });

  test("a descriptor duplication belongs to the redirect, so it does not split the command (B1)", () => {
    // `2>&1` is one operator pair. Splitting the segment at its `&` put the stdout redirect
    // that follows it into the NEXT segment, so the diff was credited although its output
    // never reached the model.
    expect(paths("git diff -- src/a.ts 2>&1 >out")).toEqual([]);
    expect(paths("git diff -- src/a.ts >out 2>&1")).toEqual([]);
    expect(paths("git diff -- src/a.ts 2>&1 | head -50")).toEqual(["src/a.ts"]);
  });

  test("a cd before a descriptor duplication still moves the directory (B1)", () => {
    // The same split made the separator a single `&`, which the cd rule reads as "did not
    // run in this shell" — so the file was credited at the root instead of under `pkg`.
    expect(paths("cd pkg 2>&1 && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd pkg 2>&1&& git diff -- a.ts")).toEqual(["pkg/a.ts"]);
  });

  test("a descriptor duplication whose target is separated by whitespace drops that target (B1)", () => {
    // `2>& 1` is the same duplication as `2>&1` — the shell allows a blank between the `&` and its
    // target. Reading the `1` as an argument credited a file named `1` the diff never printed, and
    // `>& out.txt` credited the redirect's own target as a pathspec.
    expect(paths("git diff -- a.ts 2>& 1")).toEqual(["a.ts"]);
    expect(paths("git diff -- a.ts 2>& 1 && git diff -- b.ts")).toEqual(["a.ts", "b.ts"]);
    expect(paths("git diff -- a.ts >& out.txt")).toEqual([]);
    expect(paths("git diff -- a.ts 2> err.log")).toEqual(["a.ts"]);
  });

  test("a quoted or escaped duplication target is one word, so nothing inside it is a command (B7)", () => {
    // The target of `>&` follows the same quoting rules as any word: a separator inside it is part
    // of the file name, and the text around it never ran as a `git diff`.
    expect(paths('echo >&"x; git diff -- bogus.ts ; y"')).toEqual([]);
    expect(paths("echo >&'x; git diff -- bogus.ts ; y'")).toEqual([]);
    expect(paths('echo 2>&x"; git diff -- bogus.ts ; y"')).toEqual([]);
    expect(paths("echo >&x\\;git diff -- bogus.ts")).toEqual([]);
    expect(paths('git diff -- a.ts 2>&"1" && git diff -- b.ts')).toEqual(["a.ts", "b.ts"]);
    expect(paths("git diff -- a.ts 2>&1>out")).toEqual([]);
  });

  test("an input descriptor duplication is not a list separator, so a preceding cd still holds (B1)", () => {
    // `<&` duplicates a descriptor as much as `>&` does. Splitting the segment at its `&` read the
    // `cd` as asynchronous, so the file was credited at the root instead of under `pkg`.
    expect(paths("cd pkg 0<&0 && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd pkg 0<& 0 && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd pkg < /dev/null && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
  });

  test("an input redirect's target is a file the shell reads, never a path the diff printed (B1)", () => {
    expect(paths("git diff -- a.ts < src/b.ts")).toEqual(["a.ts"]);
    expect(paths("git diff -- a.ts 0<src/b.ts")).toEqual(["a.ts"]);
    expect(paths("git diff -- a.ts <<EOF")).toEqual(["a.ts"]);
  });

  test("a cd target with a trailing slash still yields a canonical path (B4)", () => {
    // `normalize` keeps a trailing separator on the directory, so a naive join produced
    // `pkg//a.ts`, which matches no file in the repository.
    expect(paths("cd pkg/ && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd pkg/ && git diff -- ./a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd /repo/pkg/ && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
    expect(paths("cd pkg/sub/ && cd .. && git diff -- a.ts")).toEqual(["pkg/a.ts"]);
  });
});

describe("toolReadPaths — dedupe and result size", () => {
  test("a path two calls both read is credited once (AC-13)", () => {
    const git = call("Git", { subcommand: "diff", paths: ["src/a.ts"] });
    expect(toolReadPaths([read("src/a.ts"), git], "/repo")).toEqual(["src/a.ts"]);
  });

  test("first-appearance order is kept across calls", () => {
    const git = call("Git", { subcommand: "diff", paths: ["src/b.ts", "src/a.ts"] });
    expect(toolReadPaths([read("src/a.ts"), git], "/repo")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("a result at the cap credits its paths, one byte over credits none (AC-16)", () => {
    const at = call("Git", { subcommand: "diff", paths: ["src/a.ts"] }, { resultBytes: TOOL_READ_CREDIT_MAX_BYTES });
    const over = call(
      "Git",
      { subcommand: "diff", paths: ["src/a.ts"] },
      { resultBytes: TOOL_READ_CREDIT_MAX_BYTES + 1 },
    );
    expect(toolReadPaths([at], "/repo")).toEqual(["src/a.ts"]);
    expect(toolReadPaths([over], "/repo")).toEqual([]);
  });

  test("a truncated bash diff credits nothing (AC-17)", () => {
    const bash = call(
      "Bash",
      { command: "git diff s..HEAD -- src/a.ts" },
      { resultBytes: TOOL_READ_CREDIT_MAX_BYTES + 1 },
    );
    expect(toolReadPaths([bash], "/repo")).toEqual([]);
  });

  test.each([
    ["Read", { path: "src/a.ts" }],
    ["Git", { subcommand: "diff", paths: ["src/a.ts"] }],
    ["Bash", { command: "git diff s..HEAD -- src/a.ts" }],
  ] as const)("a %s result the truncation policy cut credits nothing, whatever its size (F1)", (tool, input) => {
    // 2 000 short lines are cut to 1 000 by the line-count cap and stay well
    // under the byte ceiling, so size alone would credit a file the model only
    // half saw. `truncated` is the signal that says so.
    expect(toolReadPaths([call(tool, input, { resultBytes: 900, truncated: true })], "/repo")).toEqual([]);
  });

  test.each([
    ["Read", { path: "src/a.ts" }],
    ["Git", { subcommand: "diff", paths: ["src/a.ts"] }],
    ["Bash", { command: "git diff s..HEAD -- src/a.ts" }],
  ] as const)(
    "a %s record with no truncation signal credits nothing — completeness is unknown (F1 round 2)",
    (tool, input) => {
      // A row written before the field existed, or one an ACP session produced:
      // nax never shaped the result, so nothing here says the model saw it whole.
      // Only an explicit `truncated: false` is evidence of completeness.
      const unknown: ToolCallRecord = { tool, outcome: "ok", input, resultBytes: 900, at: AT };
      expect(toolReadPaths([unknown], "/repo")).toEqual([]);
    },
  );
});

describe("normalizeReviewPath (AC-15)", () => {
  test("drops a leading ./", () => {
    expect(normalizeReviewPath("./src/a.ts", "/repo")).toBe("src/a.ts");
  });

  test("drops a path that escapes the repository", () => {
    expect(normalizeReviewPath("../x.ts", "/repo")).toBeUndefined();
  });

  test("rewrites a repo-absolute path", () => {
    expect(normalizeReviewPath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
  });
});

describe("toolReadPaths over a real Read through the coding-tool runtime (B1)", () => {
  // The synthetic fixtures above can say `truncated: false` and be right by
  // construction; this block drives the production pair instead. `Read` caps its
  // own whole-file body at the model-facing ceilings and names the delivered range
  // in a cap footer, so `applyModelTruncationPolicy` is a no-op on what it returns
  // — unless the tool states its cut, the row reads as complete and the whole file
  // is credited from a file the reviewer saw two thirds of. A real probe hit this
  // with `[Showing lines 1-909 of 2121. Use offset=910 to continue.]` recorded as
  // `truncated: false` / `resultBytes: 39528`.
  const LINES = 2_121;

  function bigFile(root: string, name: string): Promise<number> {
    // Short lines, so the line ceiling is the binding cap and the delivered body
    // stays well under the byte ceiling — the shape size alone cannot detect.
    return Bun.write(`${root}/${name}`, Array.from({ length: LINES }, (_, i) => `line ${i + 1}`).join("\n"));
  }

  function runtimeAt(root: string, calls: ToolCallRecord[]) {
    registerBuiltinCodingTools();
    const runtime = createCodingToolRuntime({
      policy: compileToolPolicy([{ tool: "Read", patterns: ["*"] }], root),
      sink: { record: (entry) => calls.push(entry), flush: async () => {} },
    });
    runtime.advertised(["Read"]);
    return runtime;
  }

  test("a file past the display cap is recorded incomplete and credits nothing", async () => {
    const root = makeTempDir("nax-read-credit-");
    try {
      await bigFile(root, "big.md");
      const calls: ToolCallRecord[] = [];
      const outcome = await runtimeAt(root, calls).callTool("Read", { path: "big.md" });
      expect(outcome.kind).toBe("ok");
      // The premise: the model saw a cut body that still fits every byte cap.
      expect(calls[0]?.resultBytes).toBeLessThanOrEqual(TOOL_READ_CREDIT_MAX_BYTES);
      expect(calls[0]?.truncated).toBe(true);
      expect(toolReadPaths(calls, root)).toEqual([]);
    } finally {
      cleanupTempDir(root);
    }
  });

  test("the deferred audit path records the same cut", async () => {
    const root = makeTempDir("nax-read-credit-deferred-");
    try {
      await bigFile(root, "big.md");
      const calls: ToolCallRecord[] = [];
      const outcome = await runtimeAt(root, calls).callTool("Read", { path: "big.md" }, { deferModelTruncation: true });
      if (outcome.kind !== "ok") throw new Error("unexpected outcome");
      // Nothing is ledged until the native `after_tool` handler settles it; the
      // policy then returns this within-cap body unchanged.
      expect(calls).toHaveLength(0);
      outcome.finalizeAudit?.(outcome.content);
      expect(calls[0]?.truncated).toBe(true);
      expect(toolReadPaths(calls, root)).toEqual([]);
    } finally {
      cleanupTempDir(root);
    }
  });

  test("a whole read under the display cap still credits its file", async () => {
    const root = makeTempDir("nax-read-credit-small-");
    try {
      await Bun.write(`${root}/small.ts`, "export const a = 1;\n");
      const calls: ToolCallRecord[] = [];
      await runtimeAt(root, calls).callTool("Read", { path: "small.ts" });
      expect(calls[0]?.truncated).toBe(false);
      expect(toolReadPaths(calls, root)).toEqual(["small.ts"]);
    } finally {
      cleanupTempDir(root);
    }
  });
});
