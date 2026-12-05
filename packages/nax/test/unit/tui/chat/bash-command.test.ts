/**
 * A Bash card's command (chat-transcript-readability US-001).
 *
 * An agent prefixes nearly every Bash call with `cd <repo> && `, so the argument the card took
 * from the command's first line was the repo path and the command itself was never visible.
 * `bashCommandArg` drops the leading `cd` segments for the one-line argument; `bashCommandRows`
 * is the whole command, unstripped and unelided, for an expanded card.
 */
import { describe, expect, test } from "bun:test";
import { bashCommandArg, bashCommandRows } from "@/tui/chat/bash-command";

/** The command's first line, with every leading `cd …&&`/`cd …;` segment taken off. */
function arg(command: string): string {
  return bashCommandArg(command);
}

describe("bashCommandArg", () => {
  test("AC-3 drops the leading cd segment and its separator", () => {
    expect(arg("cd /a/b && nax spec lint -f x")).toBe("nax spec lint -f x");
  });

  test("AC-4 drops a double-quoted cd target", () => {
    expect(arg('cd "/a b/c" && ls -la')).toBe("ls -la");
  });

  test("AC-5 drops a single-quoted cd target", () => {
    expect(arg("cd '/a b' && ls")).toBe("ls");
  });

  test("AC-6 drops a cd segment that ends in a semicolon", () => {
    expect(arg("cd /a; git status")).toBe("git status");
  });

  test("AC-7 drops every leading cd segment of the chain", () => {
    expect(arg("cd /a && cd b && ls")).toBe("ls");
  });

  test("AC-8 keeps the last cd when no command follows it", () => {
    expect(arg("cd /a && cd b")).toBe("cd b");
  });

  test("AC-9 keeps a command that is only a cd", () => {
    expect(arg("cd /a")).toBe("cd /a");
  });

  test("AC-10 keeps the first line whole when only whitespace would remain", () => {
    expect(arg("cd /a && ")).toBe("cd /a && ");
  });

  test("AC-11 leaves a cd that is not the first segment alone", () => {
    expect(arg("ls && cd /a")).toBe("ls && cd /a");
  });

  test("AC-12 takes the first line of a multi-line command before stripping it", () => {
    expect(arg("cd /a && python3 - <<'PY'\nprint(1)\nPY")).toBe("python3 - <<'PY'");
  });

  test("keeps a separator with no spaces around it", () => {
    expect(arg("cd /a;ls -la")).toBe("ls -la");
    expect(arg("cd /a&&ls -la")).toBe("ls -la");
  });

  test("keeps a quoted cd target that carries the separator's characters", () => {
    expect(arg('cd "/a && b" && ls')).toBe("ls");
  });

  test("leaves a command with no leading cd unchanged", () => {
    expect(arg("bun run typecheck")).toBe("bun run typecheck");
  });

  test("keeps the first line's own trailing whitespace when nothing follows it", () => {
    expect(arg("cd /a;   ")).toBe("cd /a;   ");
  });
});

describe("bashCommandRows", () => {
  test("AC-13 prefixes the first row with $ and indents every later row two columns", () => {
    expect(bashCommandRows("python3 - <<'PY'\nprint(1)\nPY")).toEqual(["$ python3 - <<'PY'", "  print(1)", "  PY"]);
  });

  test("draws a one-line command as one row", () => {
    expect(bashCommandRows("ls -la")).toEqual(["$ ls -la"]);
  });

  test("keeps the command a card's argument would have stripped and elided", () => {
    const long = "a".repeat(70);
    expect(bashCommandRows(`cd /r && ${long}`)).toEqual([`$ cd /r && ${long}`]);
  });

  test("keeps an empty line inside the command as an indented row", () => {
    expect(bashCommandRows("ls\n\necho done")).toEqual(["$ ls", "  ", "  echo done"]);
  });

  test("adds no row for a trailing newline", () => {
    expect(bashCommandRows("ls\n")).toEqual(["$ ls"]);
  });

  test("has no rows for an empty command", () => {
    expect(bashCommandRows("")).toEqual([]);
  });
});
