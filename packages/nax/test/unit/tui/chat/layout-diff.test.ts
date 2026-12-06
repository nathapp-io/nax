import { describe, expect, test } from "bun:test";
import { layoutTranscript } from "@/tui/chat/layout";
import { diffRows } from "@/tui/chat/layout-diff";
import type { LayoutContext } from "@/tui/chat/layout-lines";
import { displayWidth, plainText, type Span, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";
import type { DiffLine } from "@/tui/chat/tool-card-diff";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const theme: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** The 16-colour theme: it defines neither `diffAdd` nor `diffRemove`. */
const ansiTheme: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 1 });

/** The five columns a card's later summary lines and its diff lines start at. */
const CARD_INDENT = "     ";
/** One added line longer than the 24 text columns a diff has at width 30. */
const LONG_TEXT = "abcdefghijklmnopqrstuvwxyz0123";
const WIDTH = 30;

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

/** A layout context at `width`, drawn with `drawnTheme`. */
function context(width = WIDTH, drawnTheme: ChatTheme = theme): LayoutContext {
  return { width, theme: drawnTheme, expanded: true };
}

/** The plain text of every row. */
function texts(rows: readonly StyledLine[]): readonly string[] {
  return rows.map(plainText);
}

/** The rows `diffRows` draws for one diff line at `width`. */
function rows(sign: DiffLine["sign"], text: string, width = WIDTH, drawnTheme: ChatTheme = theme): readonly string[] {
  return texts(diffRows({ sign, text }, context(width, drawnTheme)));
}

/** A code line whose words, not its columns, decide where its rows end. */
const CODE_TEXT = "const value = computeSomething(alpha, beta);";

/** An ok Edit replacing `x` with `newText`, the over-wide line by default. */
function editEntry(newText = LONG_TEXT): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "Edit",
    input: { path: "x.ts", old_string: "x", new_string: newText },
    startedAt: "2026-10-01T00:00:00.000Z",
    status: "ok",
    children: [],
  };
}

/** Every span of every row, flattened, so a whole-line style assertion is one loop. */
function spansOf(rows: readonly StyledLine[]): readonly Span[] {
  return rows.flat();
}

describe("diffRows", () => {
  test("AC-9 wraps an added line that does not fit and keeps its text column", () => {
    expect(rows("+", LONG_TEXT)).toEqual([`${CARD_INDENT}+abcdefghijklmnopqrstuvwx`, `${CARD_INDENT} yz0123`]);
  });

  test("AC-10 bands every span of every row, indent and sign column included", () => {
    const drawn = diffRows({ sign: "+", text: LONG_TEXT }, context());
    expect(drawn).toHaveLength(2);
    for (const span of spansOf(drawn)) expect(span.background).toBe("diffAdd");
  });

  test("AC-11 colours a removed line danger where the theme has no diff background", () => {
    const drawn = diffRows({ sign: "-", text: LONG_TEXT }, context(WIDTH, ansiTheme));
    expect(drawn).toHaveLength(2);
    for (const span of spansOf(drawn)) expect(span.color).toBe("danger");
  });

  test("AC-12 keeps a removed line's leading spaces when it fits", () => {
    expect(rows("-", "    x")).toEqual([`${CARD_INDENT}-    x`]);
  });

  test("AC-13 keeps a whitespace-only added line's spaces when it fits", () => {
    expect(rows("+", "   ")).toEqual([`${CARD_INDENT}+   `]);
  });

  test("AC-14 keeps every space of a line it has to cut, and starts the text in the same column", () => {
    expect(rows("+", `    ${"a".repeat(26)}`)).toEqual([
      `${CARD_INDENT}+    ${"a".repeat(20)}`,
      `${CARD_INDENT} ${"a".repeat(6)}`,
    ]);
  });

  test("AC-15 draws a context line's sign column unstyled", () => {
    const drawn = diffRows({ sign: " ", text: "short" }, context());
    expect(texts(drawn)).toEqual([`${CARD_INDENT} short`]);
    for (const span of spansOf(drawn))
      expect({ color: span.color, background: span.background }).toEqual({
        color: undefined,
        background: undefined,
      });
  });

  test("AC-16 draws an empty text as the indent and the sign alone", () => {
    expect(rows("-", "")).toEqual([`${CARD_INDENT}-`]);
  });

  test("AC-19 yields one-column pieces where the indent and sign leave no text column", () => {
    const drawn = rows("+", "abcdef", 6);
    expect(drawn).toHaveLength(6);
    expect(drawn[0]).toBe(`${CARD_INDENT}+a`);
    expect(drawn.slice(1)).toEqual([..."bcdef"].map((character) => `${CARD_INDENT} ${character}`));
  });
});

describe("diffRows: a wide line breaks after a space", () => {
  test("US-004 AC-1 ends a wide added line after the last space it can hold", () => {
    expect(rows("+", "alpha beta gamma delta epsilon")).toEqual([
      `${CARD_INDENT}+alpha beta gamma delta `,
      `${CARD_INDENT} epsilon`,
    ]);
  });

  test("US-004 AC-2 breaks a wide removed code line at its spaces", () => {
    expect(rows("-", CODE_TEXT)).toEqual([
      `${CARD_INDENT}-const value = `,
      `${CARD_INDENT} computeSomething(alpha, `,
      `${CARD_INDENT} beta);`,
    ]);
  });

  test("US-004 AC-3 keeps every character of a broken code line", () => {
    const joined = rows("-", CODE_TEXT)
      .map((row) => row.slice(CARD_INDENT.length + 1))
      .join("");
    expect(joined).toBe(CODE_TEXT);
  });

  test("US-004 AC-4 keeps a line's own indentation when it breaks at a space", () => {
    expect(rows("+", "    if (x) { return yes; } else { no(); }")).toEqual([
      `${CARD_INDENT}+    if (x) { return `,
      `${CARD_INDENT} yes; } else { no(); }`,
    ]);
  });

  test("US-004 AC-5 cuts a line with no space at the budget, as the column cut gives", () => {
    expect(rows("+", "a".repeat(30))).toEqual([`${CARD_INDENT}+${"a".repeat(24)}`, `${CARD_INDENT} ${"a".repeat(6)}`]);
  });

  test("US-004 AC-6 cuts leading spaces and one word at the budget, since no space has text before it", () => {
    expect(rows("+", `    ${"a".repeat(26)}`)).toEqual([
      `${CARD_INDENT}+    ${"a".repeat(20)}`,
      `${CARD_INDENT} ${"a".repeat(6)}`,
    ]);
  });

  test("US-004 AC-7 draws a line that fits as the one row it always was", () => {
    expect(rows("+", "a b")).toEqual([`${CARD_INDENT}+a b`]);
  });

  test("US-004 AC-8 keeps every row of a hundred-word line no wider than the width", () => {
    const hundredWords = Array.from({ length: 100 }, () => "word").join(" ");
    const drawn = diffRows({ sign: "+", text: hundredWords }, context());
    expect(drawn.length).toBeGreaterThan(1);
    for (const row of drawn) expect(displayWidth(plainText(row))).toBeLessThanOrEqual(WIDTH);
  });

  test("US-004 AC-9 cuts a word as wide as the budget at the budget, so the next row starts with its space", () => {
    expect(rows("+", "abcdefghijklmnopqrstuvwx yz")).toEqual([
      `${CARD_INDENT}+abcdefghijklmnopqrstuvwx`,
      `${CARD_INDENT}  yz`,
    ]);
  });
});

/**
 * A zero-width combining mark (`U+1D185`, MUSICAL SYMBOL COMBINING DOIT). It joins the `a`
 * before it into one cluster of surrogate pairs far wider in code units than in columns, so the
 * window the break search hands `chunkSpans` is the first place a code-unit cut can land between
 * the two halves of a character.
 */
const COMBINING = "\u{1D185}";
/** A line of surrogate pairs with a sentence after it, so the window and the break search both run. */
const PAIRED_TEXT = `aa${COMBINING.repeat(100)} abcdefghijklmnopqrstuvwxy`;

describe("diffRows: a row is text a terminal can draw", () => {
  test("US-004 B2 emits only well-formed rows of a line a code-unit cut can split mid-character", () => {
    const drawn = rows("+", PAIRED_TEXT);
    expect(drawn.length).toBeGreaterThan(1);
    for (const row of drawn) expect(row.isWellFormed()).toBe(true);
  });

  test("US-004 B2 still gives the line back exactly and keeps every row inside the width", () => {
    const drawn = rows("+", PAIRED_TEXT);
    expect(drawn.map((row) => row.slice(CARD_INDENT.length + 1)).join("")).toBe(PAIRED_TEXT);
    for (const row of drawn) expect(displayWidth(row)).toBeLessThanOrEqual(WIDTH);
  });
});

describe("layoutTranscript: an Edit card's diff rows", () => {
  test("AC-17 keeps a wrapped added line's continuation in the text column", () => {
    const drawn = texts(layoutTranscript([editEntry()], { width: WIDTH, theme, expanded: true }));
    expect(drawn).toContain(`${CARD_INDENT} yz0123`);
  });

  test("US-004 AC-10 draws an expanded Edit's added line as the rows its spaces give", () => {
    const entry = editEntry("alpha beta gamma delta epsilon");
    const drawn = texts(layoutTranscript([entry], { width: WIDTH, theme, expanded: true }));
    expect(drawn.filter((row) => row.startsWith(`${CARD_INDENT}+`))).toEqual([
      `${CARD_INDENT}+alpha beta gamma delta `,
    ]);
    expect(drawn).toContain(`${CARD_INDENT} epsilon`);
  });
});
