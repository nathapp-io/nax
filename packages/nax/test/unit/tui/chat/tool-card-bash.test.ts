/**
 * Bash cards (chat-transcript-readability US-001) and the diff module split.
 *
 * `tool-card.ts` was at the 600-line source limit, so `diffLines` and `DiffLine` moved into
 * `tool-card-diff.ts` and are re-exported from `tool-card.ts`: `ask-card.ts`, `AskCard.tsx`
 * and `layout.ts` keep the import they had. The Bash cases live here rather than in
 * `tool-card.test.ts`, which is close to its own size limit.
 *
 * A Bash card's argument is the command with the agent's leading `cd <repo> && ` taken off,
 * collapsed result lines are clipped to one row each, and an expanded card lists the whole
 * command above its result.
 */
import { describe, expect, test } from "bun:test";
import { layoutTranscript } from "@/tui/chat/layout";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { type DiffLine, diffLines, TOOL_ARG_LIMIT, toolCardModel } from "@/tui/chat/tool-card";
import { diffLines as diffLinesFromModule } from "@/tui/chat/tool-card-diff";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The theme the layout cases draw with: Unicode glyphs, so `⎿` and `…`. */
const theme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** Five result lines: a collapsed card keeps the first three of them. */
const FIVE_LINES = "l1\nl2\nl3\nl4\nl5";
/** The newline-separated pair every diff case here compares. */
const OLD_TEXT = "a\nb";
const NEW_TEXT = "a\nc";
/** The three lines `OLD_TEXT` and `NEW_TEXT` diff to: the shared line, then the change. */
const THREE_LINE_DIFF: readonly DiffLine[] = [
  { sign: " ", text: "a" },
  { sign: "-", text: "b" },
  { sign: "+", text: "c" },
];

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "Bash",
    input: { command: "ls" },
    startedAt: AT,
    endedAt: AT,
    status: "ok",
    children: [],
    ...overrides,
  };
}

/** The card of one ok Bash call, collapsed unless `expanded`. */
function card(overrides: Partial<ToolEntry> = {}, expanded = false): ReturnType<typeof toolCardModel> {
  return toolCardModel(toolEntry(overrides), { expanded });
}

/** The summary texts of one card. */
function texts(model: ReturnType<typeof toolCardModel>): readonly string[] {
  return model.summary.map((line) => line.text);
}

/** A transcript of one entry laid out at `width`, collapsed unless `expanded`. */
function layoutOf(entry: ToolEntry, width: number, expanded = false): readonly string[] {
  return layoutTranscript([entry], { width, theme, expanded }).map(plainText);
}

describe("diffLines module split", () => {
  test("AC-1 emits the real diff lines from tool-card-diff.ts", () => {
    expect(diffLinesFromModule(OLD_TEXT, NEW_TEXT)).toEqual(THREE_LINE_DIFF);
  });

  test("AC-2 keeps tool-card.ts exporting the same diffLines", () => {
    expect(diffLines(OLD_TEXT, NEW_TEXT)).toEqual(THREE_LINE_DIFF);
  });

  test("re-exports the module's own function, not a second implementation", () => {
    expect(diffLines).toBe(diffLinesFromModule);
  });
});

describe("Bash card argument", () => {
  test("AC-14 shows the command without the agent's cd prefix", () => {
    const model = card({ input: { command: "cd /Users/x/repo && gh pr view 1" } });
    expect(model.arg).toBe("gh pr view 1");
  });

  test("AC-15 elides the stripped command at TOOL_ARG_LIMIT", () => {
    const model = card({ input: { command: `cd /r && ${"a".repeat(70)}` } });
    expect(model.arg).toBe(`${"a".repeat(TOOL_ARG_LIMIT)}…`);
  });

  test("keeps a command with no cd prefix as it is", () => {
    expect(card({ input: { command: "bun run typecheck" } }).arg).toBe("bun run typecheck");
  });
});

describe("Bash card argument with leading environment segments (US-003)", () => {
  /** The card's argument for one Bash command. */
  function commandArg(command: string): string | undefined {
    return card({ input: { command } }).arg;
  }

  test("AC-1 strips a leading export assignment ended by a semicolon", () => {
    expect(commandArg('export PATH="$HOME/bin:$PATH"; npm test')).toBe("npm test");
  });

  test("AC-2 strips several export assignments and both separator kinds", () => {
    expect(commandArg("export A=1 B='two words' && export C=3; bun run lint")).toBe("bun run lint");
  });

  test("AC-3 strips a cd segment and a bare assignment after it", () => {
    expect(commandArg("cd /repo && NODE_ENV=test; bun test")).toBe("bun test");
  });

  test("AC-4 strips a leading export and a later cd segment", () => {
    expect(commandArg("export NODE_OPTIONS=--experimental-vm-modules; cd /repo && npm exec turbo build")).toBe(
      "npm exec turbo build",
    );
  });

  test("AC-5 keeps an assignment that no separator ends", () => {
    expect(commandArg("FOO=1 bun test")).toBe("FOO=1 bun test");
  });

  test("AC-6 keeps a command that is nothing but an assignment segment", () => {
    expect(commandArg("export A=1;")).toBe("export A=1;");
  });

  test("AC-7 leaves an assignment segment that is not at the start alone", () => {
    expect(commandArg("ls && export A=1; pwd")).toBe("ls && export A=1; pwd");
  });

  test("keeps a bare segment that holds more than one assignment", () => {
    expect(commandArg("A=1 B=2; bun test")).toBe("A=1 B=2; bun test");
  });

  test("keeps an export with no value", () => {
    expect(commandArg("export PATH; bun test")).toBe("export PATH; bun test");
  });

  test("leaves another leading shell segment in place", () => {
    expect(commandArg("set -e; bun test")).toBe("set -e; bun test");
  });
});

describe("Bash collapsed result", () => {
  test("AC-5 drops trailing empty preview lines without counting them as hidden", () => {
    const model = card({ preview: 'exit 0\n[{"n":11}]\n\n' });
    expect(texts(model)).toEqual(["exit 0", '[{"n":11}]']);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-16 draws the first three result lines plain and clipped", () => {
    expect(card({ input: { command: "ls" }, preview: FIVE_LINES }).summary).toEqual([
      { text: "l1", tone: "plain", clip: true },
      { text: "l2", tone: "plain", clip: true },
      { text: "l3", tone: "plain", clip: true },
    ]);
  });

  test("AC-17 counts the result lines the collapse withholds", () => {
    expect(card({ preview: FIVE_LINES }).hiddenLines).toBe(2);
  });

  test("AC-18 clips a 300-character result line onto one row", () => {
    const rows = layoutOf(toolEntry({ preview: "x".repeat(300) }), 80);
    expect(rows).toHaveLength(2);
    const result = rows[1] ?? "";
    expect(result.startsWith(`  ${theme.glyphs.result}  `)).toBe(true);
    expect(result.endsWith("…")).toBe(true);
    expect(displayWidth(result)).toBeLessThanOrEqual(80);
  });

  test("draws no command row while collapsed", () => {
    expect(texts(card({ input: { command: "cd /r && ls" }, preview: "l1" }))).toEqual(["l1"]);
  });
});

test("AC-7 leaves exactly one separator row after a result with trailing blanks", () => {
  const entries = [toolEntry({ preview: "exit 0\nok\n\n" }), { kind: "reply" as const, turnId: "t1", text: "next" }];
  const rows = layoutTranscript(entries, { width: 80, theme, expanded: false }).map(plainText);
  const okRow = rows.findIndex((row) => row.endsWith("ok"));
  const between = rows.slice(okRow + 1, rows.indexOf("⏺ next"));
  expect(between).toHaveLength(1);
  expect(between[0]?.trim()).toBe("");
});

describe("Bash expanded result", () => {
  test("AC-6 removes trailing blank rows after the command", () => {
    expect(texts(card({ input: { command: "ls" }, preview: "a\n\n\n" }, true))).toEqual(["$ ls", "a"]);
  });

  test("AC-12 blank-only result adds no result rows", () => {
    const model = card({ input: { command: "ls" }, preview: "\n  \n" }, true);
    expect(texts(model)).toEqual(["$ ls"]);
    expect(model.hiddenLines).toBe(0);
  });

  test("F1 preserves the truncation notice for a blank-only result", () => {
    const model = card({ input: { command: "ls" }, preview: "  \n... [truncated: showing 10 of 20 bytes]" }, true);
    expect(texts(model)).toEqual(["$ ls", "… truncated · showing 10 of 20 bytes"]);
    expect(model.summary.at(-1)?.tone).toBe("muted");
  });

  test("AC-19 lists the whole command above the result", () => {
    expect(card({ input: { command: "cd /r && ls" }, preview: "l1\nl2" }, true).summary).toEqual([
      { text: "$ cd /r && ls", tone: "muted" },
      { text: "l1", tone: "plain" },
      { text: "l2", tone: "plain" },
    ]);
  });

  test("AC-20 withholds nothing when expanded", () => {
    expect(card({ input: { command: "cd /r && ls" }, preview: "l1\nl2" }, true).hiddenLines).toBe(0);
  });

  test("AC-21 keeps the Done row after the command rows", () => {
    expect(texts(card({ input: { command: "true" }, preview: "" }, true))).toEqual(["$ true", "Done"]);
  });

  test("AC-22 adds no command row when the command is not a string", () => {
    expect(texts(card({ input: { command: 42 }, preview: "l1" }, true))).toEqual(["l1"]);
  });

  test("keeps every result line unclipped when expanded", () => {
    expect(card({ input: {}, preview: FIVE_LINES }, true).summary).toEqual([
      { text: "l1", tone: "plain" },
      { text: "l2", tone: "plain" },
      { text: "l3", tone: "plain" },
      { text: "l4", tone: "plain" },
      { text: "l5", tone: "plain" },
    ]);
  });

  test("lays the command rows out under the card indent", () => {
    const rows = layoutOf(toolEntry({ input: { command: "cd /r && ls" }, preview: "l1" }), 80, true);
    expect(rows).toEqual([
      `${theme.glyphs.bullet} Bash(ls)`,
      `  ${theme.glyphs.result}  $ cd /r && ls`,
      `${" ".repeat(5)}l1`,
    ]);
  });
});
