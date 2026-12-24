/** Which directory a `git diff` ran in, and whether it ran at all, decides the file it showed. */
import { describe, expect, test } from "bun:test";
import { toolReadPaths } from "@/workflow/review-tool-reads";

const paths = (command: string): string[] =>
  toolReadPaths(
    [
      {
        tool: "Bash",
        outcome: "ok",
        input: { command },
        resultBytes: 120,
        at: "2026-01-01T00:00:00.000Z",
        truncated: false,
      },
    ],
    "/repo",
  );

describe("toolReadPaths — directory changes it cannot follow", () => {
  test.each([
    "pushd pkg && git diff -- a.ts",
    "cd pkg && popd && git diff -- a.ts",
    "{ cd pkg; git diff -- a.ts; }",
    "{ cd pkg && git diff -- a.ts; }",
    "( cd pkg; git diff -- a.ts )",
    "(cd pkg; git diff -- a.ts )",
    "builtin cd pkg && git diff -- a.ts",
    "command cd pkg && git diff -- a.ts",
    "if cd pkg; then true; fi; git diff -- a.ts",
    "! cd pkg; git diff -- a.ts",
    "X=1 cd pkg && git diff -- a.ts",
    'eval "cd pkg" && git diff -- a.ts',
    "(ls; cd pkg; git diff -- a.ts ); git diff -- a.ts",
    "{ ls; cd pkg; } & git diff -- a.ts",
    "if true; then ls; cd pkg; fi; git diff -- a.ts",
    "ls | (true; cd pkg; git diff -- a.ts )",
    "ls | { true; cd pkg; }; git diff -- a.ts",
    "test -d x || cd pkg; git diff -- a.ts",
    "test -d x || cd pkg && git diff -- a.ts",
    "test -d x || pushd pkg; git diff -- a.ts",
    "false && cd pkg; git diff -- a.ts",
    "false && cd pkg\ngit diff -- a.ts",
  ])("credits no relative path after %j", (command) => {
    expect(paths(command)).toEqual([]);
  });

  test.each([
    ["pushd pkg && git diff -- /repo/a.ts", ["a.ts"]],
    ["pushd pkg; cd /repo/lib && git diff -- a.ts", ["lib/a.ts"]],
    ["ls && cd pkg && git diff -- a.ts", ["pkg/a.ts"]],
    ["cd pkg && cd sub; git diff -- a.ts", ["pkg/sub/a.ts"]],
    ["B=$(git merge-base x y); cd pkg; git diff $B -- a.ts", ["pkg/a.ts"]],
    ["cat src/cd.ts && git diff -- a.ts", ["a.ts"]],
    ["ls cd-player && git diff -- a.ts", ["a.ts"]],
    ["git diff -- cd && git diff -- a.ts", ["cd", "a.ts"]],
  ])("still credits %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });

  test.each([
    ["cd pkg && true & git diff -- a.ts", ["a.ts"]],
    ["cd pkg && ls | head & git diff -- a.ts", ["a.ts"]],
    ["cd lib; cd /repo/pkg && true & git diff -- a.ts", ["lib/a.ts"]],
  ])("a background list leaves the directory where it was: %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });
});

describe("toolReadPaths — heredocs", () => {
  test.each([
    "cat <<EOF\ngit diff -- a.ts\nEOF",
    "cat <<-EOF\n\tgit diff -- a.ts\n\tEOF",
    "cat <<'EOF' > notes.md\ngit diff -- a.ts\nEOF",
    "cat 0<<EOF\ngit diff -- a.ts\nEOF",
    "true && cat <<EOF; true\ngit diff -- a.ts\nEOF",
    "ls | cat <<EOF\ngit diff -- a.ts\nEOF",
  ])("a git diff line inside the body credits nothing: %j", (command) => {
    expect(paths(command)).toEqual([]);
  });

  test.each([
    ["git diff -- a.ts\ncat <<EOF\ntext\nEOF", ["a.ts"]],
    ["cat <<EOF && git diff -- a.ts\ntext\nEOF", ["a.ts"]],
    ["cat <<<text\ngit diff -- a.ts", ["a.ts"]],
    ["echo '<<EOF'\ngit diff -- a.ts", ["a.ts"]],
  ])("a git diff outside the body still credits: %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });
});

describe("toolReadPaths — a git diff that may not have run", () => {
  test.each([
    "test -f x && git diff -- a.ts; echo done",
    "test -f x && git diff -- a.ts\necho done",
    "test -f x && git diff -- a.ts || true",
    "test -f x && git diff -- a.ts & wait",
    "test -f x && git diff -- a.ts | head; echo done",
    "test -f x && { ls; git diff -- a.ts; }; echo done",
    "test -f x &&\ngit diff -- a.ts; echo done",
    "test -f x && # note\n\n  git diff -- a.ts\necho done",
    "test -f x &&\n  git diff -- a.ts || true",
    "true ||\ngit diff -- a.ts",
    "cat <<EOF &&\ngit diff -- a.ts\nEOF",
    "true && <<EOF\ngit diff -- a.ts\nEOF",
    "if test -f x\nthen\ngit diff -- a.ts\nfi",
    "while read f\ndo\ngit diff -- a.ts\ndone",
    "show() {\ngit diff -- a.ts\n}",
    "show () {\ngit diff -- a.ts\n}",
    "function show {\ngit diff -- a.ts\n}",
  ])("credits nothing for %j", (command) => {
    expect(paths(command)).toEqual([]);
  });

  // A skipped diff in the last list fails the whole command, which then earns no credit at all.
  test.each([
    ["test -f x && git diff -- a.ts", ["a.ts"]],
    ["test -f x && git diff -- a.ts | head", ["a.ts"]],
    ["test -f x && git diff -- a.ts;\n", ["a.ts"]],
    ["echo start && git diff -- a.ts; git diff -- b.ts", ["a.ts", "b.ts"]],
    ["git diff -- a.ts && git diff -- b.ts; echo done", ["a.ts", "b.ts"]],
    ["ls; git diff -- a.ts; echo done", ["a.ts"]],
    ["test -f x && ls; git diff -- a.ts; echo done", ["a.ts"]],
    ["{ ls; git diff -- a.ts; }", ["a.ts"]],
    ["grep 'foo(' x; git diff -- a.ts", ["a.ts"]],
    ['grep "main()" x; git diff -- a.ts', ["a.ts"]],
    ["grep main\\(\\) x; git diff -- a.ts", ["a.ts"]],
    ["cd pkg &&\ngit diff -- a.ts", ["pkg/a.ts"]],
  ])("still credits %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });
});
