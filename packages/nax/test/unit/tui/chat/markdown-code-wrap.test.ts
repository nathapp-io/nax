import { afterEach, describe, expect, test } from "bun:test";
import { layoutTranscript } from "@/tui/chat/layout";
import { _markdownDeps, renderMarkdown } from "@/tui/chat/markdown";
import { displayWidth, plainText, type Span, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const theme: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 3 });
const WIDTH = 40;
const CJK_WIDTH = 20;
/** Below the twelve columns a block needs for the wider continuation indent. */
const BLOCK_WIDTH = 8;
const LAYOUT_WIDTH = 80;
const FENCE = "```";

/** A code line exactly 120 columns wide: three rows at 40, and no space on a break either. */
const WIDE_CODE = `const value = "${"a".repeat(103)}";`;
/** A code line 20 columns wide: one row at 40. */
const SHORT_CODE = "const line = 1; // a";
/** Thirty two-column characters: 60 columns that must never be split in half. */
const CJK_CODE = "日".repeat(30);
/** A code line 30 columns wide: five rows in a block only 8 columns wide. */
const NARROW_CODE = `const n = ${"7".repeat(19)};`;
/** The word the end of the 150-column line carries, so a cut shows up as a missing word. */
const TAIL_WORD = "TAILWORD";
const LONG_CODE = `${"x".repeat(150 - TAIL_WORD.length - 1)} ${TAIL_WORD}`;

/** One fenced block around `code`, with `language` written after the opening fence. */
function fence(code: string, language: string = "ts"): string {
  return `${FENCE}${language}\n${code}\n${FENCE}`;
}

function renderWrapped(source: string, width: number, minWidth?: number): readonly StyledLine[] {
  return renderMarkdown(source, { width, minWidth, theme, wrapCode: true });
}

function texts(lines: readonly StyledLine[]): readonly string[] {
  return lines.map(plainText);
}

/** The rows between a fenced block's top and bottom lines — its code rows. */
function codeRows(lines: readonly StyledLine[]): readonly StyledLine[] {
  expect(lines.length).toBeGreaterThanOrEqual(2);
  return lines.slice(1, -1);
}

/** The code spans of one row: everything after the muted `codeSide` prefix span. */
function codeSpansOf(row: StyledLine): readonly Span[] {
  expect(row[0].color).toBe("muted");
  expect(row[0].text.startsWith(theme.glyphs.codeSide)).toBe(true);
  return row.slice(1);
}

/** One row's code text: the `codeSide` glyph and the `indent` columns after it removed. */
function codeTextOf(row: StyledLine, indent: number): string {
  const prefix = `${theme.glyphs.codeSide}${" ".repeat(indent)}`;
  expect(row[0].text).toBe(prefix);
  return plainText(row).slice(prefix.length);
}

/** A block's code text, prefixes removed and the rows joined back into the source line. */
function joinedCode(rows: readonly StyledLine[], firstIndent: number, restIndent: number): string {
  return rows.map((row, index) => codeTextOf(row, index === 0 ? firstIndent : restIndent)).join("");
}

describe("renderMarkdown code wrapping", () => {
  const rows = (): readonly StyledLine[] => codeRows(renderWrapped(fence(WIDE_CODE), WIDTH));

  test("AC-1 draws every row of a 120-column code line within the width", () => {
    const lines = renderWrapped(fence(WIDE_CODE), WIDTH);
    for (const line of lines) expect(displayWidth(plainText(line))).toBeLessThanOrEqual(WIDTH);
    expect(codeRows(lines).length).toBeGreaterThan(1);
  });

  test("AC-2 keeps every column of the code line across the rows", () => {
    expect(rows().length).toBeGreaterThan(1);
    expect(joinedCode(rows(), 1, 3)).toBe(WIDE_CODE);
  });

  test("AC-3 starts the first code row with the codeSide glyph and one space", () => {
    const [first] = rows();
    expect(plainText(first).startsWith(`${theme.glyphs.codeSide} ${WIDE_CODE[0]}`)).toBe(true);
    // The first row fills the block's own columns, so its prefix really is the row's own.
    expect(codeTextOf(first, 1)).toHaveLength(WIDTH - 2);
  });

  test("AC-4 starts every continuation row with the codeSide glyph and three spaces", () => {
    const continuations = rows().slice(1);
    expect(continuations.length).toBeGreaterThan(0);
    for (const row of continuations) expect(row[0].text).toBe(`${theme.glyphs.codeSide}   `);
  });

  test("AC-5 draws a code line that fits as one row, unchanged", () => {
    const textRows = codeRows(renderWrapped(fence(SHORT_CODE), WIDTH));
    expect(texts(textRows)).toEqual([`${theme.glyphs.codeSide} ${SHORT_CODE}`]);
  });

  test("AC-6 leaves an over-wide code line whole without wrapCode", () => {
    const omitted = renderMarkdown(fence(WIDE_CODE), { width: WIDTH, theme });
    const declined = renderMarkdown(fence(WIDE_CODE), { width: WIDTH, theme, wrapCode: false });
    for (const lines of [omitted, declined]) {
      const whole = codeRows(lines);
      expect(texts(whole)).toEqual([`${theme.glyphs.codeSide} ${WIDE_CODE}`]);
      expect(displayWidth(plainText(whole[0]))).toBeGreaterThan(WIDTH);
    }
  });
});

describe("renderMarkdown code wrapping of wide characters", () => {
  const rows = (): readonly StyledLine[] => codeRows(renderWrapped(fence(CJK_CODE), CJK_WIDTH));

  test("AC-7 draws every row of a CJK code line within the width", () => {
    const lines = renderWrapped(fence(CJK_CODE), CJK_WIDTH);
    for (const line of lines) expect(displayWidth(plainText(line))).toBeLessThanOrEqual(CJK_WIDTH);
    expect(rows().length).toBeGreaterThan(1);
  });

  test("AC-8 keeps every character of the CJK code line across the rows", () => {
    expect(rows().length).toBeGreaterThan(1);
    expect(joinedCode(rows(), 1, 3)).toBe(CJK_CODE);
  });
});

describe("renderMarkdown code wrapping keeps highlighting", () => {
  const highlight = _markdownDeps.highlight;

  afterEach(() => {
    _markdownDeps.highlight = highlight;
  });

  test("AC-9 keeps the keyword colour on the code text of every row", () => {
    _markdownDeps.highlight = (code: string) => `<span class="hljs-keyword">${code}</span>`;
    const rows = codeRows(renderWrapped(fence(WIDE_CODE), WIDTH));
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      const spans = codeSpansOf(row);
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) expect(span.color).toBe("syntaxKeyword");
    }
  });
});

describe("renderMarkdown code wrapping in a narrow block", () => {
  const lines = (): readonly StyledLine[] => renderWrapped(fence(NARROW_CODE), BLOCK_WIDTH, BLOCK_WIDTH);

  test("AC-10 draws every row, the top line included, within the width", () => {
    for (const line of lines()) expect(displayWidth(plainText(line))).toBeLessThanOrEqual(BLOCK_WIDTH);
    expect(codeRows(lines()).length).toBeGreaterThan(1);
  });

  test("AC-11 continues with the codeSide glyph and one space in a narrow block", () => {
    const continuations = codeRows(lines()).slice(1);
    expect(continuations.length).toBeGreaterThan(0);
    for (const row of continuations) expect(row[0].text).toBe(`${theme.glyphs.codeSide} `);
  });
});

describe("layoutTranscript reply code wrapping", () => {
  const entry: TranscriptEntry = { kind: "reply", turnId: "t1", text: fence(LONG_CODE) };

  function replyLines(): readonly StyledLine[] {
    return layoutTranscript([entry], { width: LAYOUT_WIDTH, theme, expanded: false });
  }

  test("AC-12 draws no row wider than the layout", () => {
    const lines = replyLines();
    for (const line of lines) expect(displayWidth(plainText(line))).toBeLessThanOrEqual(LAYOUT_WIDTH);
    expect(lines.length).toBeGreaterThan(3);
  });

  test("AC-13 keeps the end of the code line", () => {
    expect(texts(replyLines()).some((text) => text.includes(TAIL_WORD))).toBe(true);
  });
});
