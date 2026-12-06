import { describe, expect, test } from "bun:test";
import { layoutTranscript } from "@/tui/chat/layout";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";
import { SEARCH_PREVIEW_LINES, type ToolCardModel, toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The default theme: colour on, Unicode glyphs (no `NAX_ASCII`). */
const theme: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** The width the layout cases draw at: narrow enough that one long result line cannot fit. */
const WIDTH = 40;

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "Grep",
    input: { pattern: "x" },
    startedAt: AT,
    status: "ok",
    children: [],
    ...overrides,
  };
}

/** The card for one finished tool entry, at the expansion a reader draws it with. */
function okCard(overrides: Partial<ToolEntry> = {}, expanded = false): ToolCardModel {
  return toolCardModel(toolEntry(overrides), { expanded });
}

/** The summary texts of one Grep or Glob card. */
function summaryTexts(overrides: Partial<ToolEntry>, expanded = false): readonly string[] {
  return okCard(overrides, expanded).summary.map((line) => line.text);
}

/** Five match lines: three fit a collapsed card's preview, two are counted. */
const FIVE_MATCHES = "a.ts:1:x\nb.ts:2:x\nc.ts:3:x\nd.ts:4:x\ne.ts:5:x";
/** The three lines a collapsed five-match preview keeps. */
const FIRST_THREE_MATCHES = ["a.ts:1:x", "b.ts:2:x", "c.ts:3:x"];
/** The two directory lines a Glob result reports, as `packages/nax-agent/src/tools/glob.ts` writes them. */
const TWO_DIRECTORIES = "src/ a.ts b.ts\ntest/ a.test.ts";
/** Grep's leading caveat, the blank line after it, and the two matches that follow. */
const CAVEATED_MATCHES =
  "The search was performed literally and regex metacharacters were not interpreted.\n\na.ts:1:x.y\nb.ts:2:x.y";
/** The row a result cut short ends with, in the marker's own words. */
const COUNTED_TRUNCATION_ROW = "… truncated · showing 10 of 20 bytes";
/** The row a bare marker leaves: no counts were reported, so none are guessed. */
const BARE_TRUNCATION_ROW = "… truncated";

describe("SEARCH_PREVIEW_LINES", () => {
  test("AC-1 a collapsed Grep or Glob card previews three result lines", () => {
    expect(SEARCH_PREVIEW_LINES).toBe(3);
  });
});

describe("toolCardModel Grep result summary", () => {
  test("AC-2 shows the first SEARCH_PREVIEW_LINES match lines while collapsed", () => {
    expect(summaryTexts({ name: "Grep", preview: FIVE_MATCHES })).toEqual(FIRST_THREE_MATCHES);
  });

  test("AC-3 counts the match lines the collapse withholds", () => {
    expect(okCard({ name: "Grep", preview: FIVE_MATCHES }).hiddenLines).toBe(2);
  });

  test("AC-4 clips every collapsed match row to one plain row", () => {
    expect(okCard({ name: "Grep", preview: FIVE_MATCHES }).summary).toEqual([
      { text: "a.ts:1:x", tone: "plain", clip: true },
      { text: "b.ts:2:x", tone: "plain", clip: true },
      { text: "c.ts:3:x", tone: "plain", clip: true },
    ]);
  });

  test("AC-5 shows every match line whole when expanded", () => {
    const model = okCard({ name: "Grep", preview: FIVE_MATCHES }, true);
    expect(model.summary).toEqual([
      { text: "a.ts:1:x", tone: "plain" },
      { text: "b.ts:2:x", tone: "plain" },
      { text: "c.ts:3:x", tone: "plain" },
      { text: "d.ts:4:x", tone: "plain" },
      { text: "e.ts:5:x", tone: "plain" },
    ]);
  });

  test("AC-6 withholds no match line once expanded", () => {
    expect(okCard({ name: "Grep", preview: FIVE_MATCHES }, true).hiddenLines).toBe(0);
  });

  test("AC-9 shows a Grep result that found nothing as it is", () => {
    const preview = 'no matches for "foo"';
    expect(okCard({ name: "Grep", preview }).summary).toEqual([{ text: preview, tone: "plain", clip: true }]);
  });

  test("AC-11 ends a cut-short result with the truncation row and withholds nothing", () => {
    const preview = `a.ts:1:x\n... [truncated: showing 10 of 20 bytes]`;
    const model = okCard({ name: "Grep", preview });
    expect(model.summary.map((line) => line.text)).toEqual(["a.ts:1:x", COUNTED_TRUNCATION_ROW]);
    expect(model.summary[1]).toEqual({ text: COUNTED_TRUNCATION_ROW, tone: "muted" });
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-12 says Done, then the truncation row, for a result that was only a bare marker", () => {
    expect(okCard({ name: "Grep", preview: "... [truncated]" }).summary).toEqual([
      { text: "Done", tone: "muted" },
      { text: BARE_TRUNCATION_ROW, tone: "muted" },
    ]);
  });

  test("AC-15 previews Grep's caveat line with its blank line skipped", () => {
    expect(summaryTexts({ name: "Grep", preview: CAVEATED_MATCHES })).toEqual([
      "The search was performed literally and regex metacharacters were not interpreted.",
      "a.ts:1:x.y",
      "b.ts:2:x.y",
    ]);
  });

  test("AC-16 counts only the lines it does not draw, so a skipped blank line is not withheld", () => {
    expect(okCard({ name: "Grep", preview: CAVEATED_MATCHES }).hiddenLines).toBe(0);
  });

  test("AC-17 keeps the caveat's inner blank line as the second row when expanded", () => {
    const summary = okCard({ name: "Grep", preview: CAVEATED_MATCHES }, true).summary;
    expect(summary).toHaveLength(4);
    expect(summary[1]).toEqual({ text: "", tone: "plain" });
    expect(summary.map((line) => line.text)).toEqual([
      "The search was performed literally and regex metacharacters were not interpreted.",
      "",
      "a.ts:1:x.y",
      "b.ts:2:x.y",
    ]);
  });
});

describe("toolCardModel Glob result summary", () => {
  test("AC-7 previews one row per directory line", () => {
    expect(summaryTexts({ name: "Glob", input: { pattern: "**/*" }, preview: TWO_DIRECTORIES })).toEqual([
      "src/ a.ts b.ts",
      "test/ a.test.ts",
    ]);
  });

  test("AC-8 withholds nothing when both directory lines fit", () => {
    const model = okCard({ name: "Glob", input: { pattern: "**/*" }, preview: TWO_DIRECTORIES });
    expect(model.summary).toHaveLength(2);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-10 says Done for a Glob result with no text", () => {
    expect(okCard({ name: "Glob", input: { pattern: "**/*" }, preview: "" }).summary).toEqual([
      { text: "Done", tone: "muted" },
    ]);
  });

  test("AC-18 says Done for a Glob result that is only blank lines", () => {
    expect(okCard({ name: "Glob", input: { pattern: "**/*" }, preview: " \n " }).summary).toEqual([
      { text: "Done", tone: "muted" },
    ]);
  });

  test("AC-20 says Done, then the truncation row, for a Glob result that was only a bare marker", () => {
    expect(okCard({ name: "Glob", input: { pattern: "**/*" }, preview: "... [truncated]" }).summary).toEqual([
      { text: "Done", tone: "muted" },
      { text: BARE_TRUNCATION_ROW, tone: "muted" },
    ]);
  });
});

describe("toolCardModel search empty results", () => {
  const EMPTY_OR_BLANK: Array<[string, string]> = [
    ["empty", ""],
    ["blank lines only", " \n "],
  ];

  for (const name of ["Grep", "Glob"] as const) {
    test.each(EMPTY_OR_BLANK)(`AC-19 says Done for a ${name} result with %s`, (_label, text) => {
      const overrides = { name, input: { pattern: "x" }, preview: text };
      expect(okCard(overrides).summary).toEqual([{ text: "Done", tone: "muted" }]);
      expect(okCard(overrides, true).summary).toEqual([{ text: "Done", tone: "muted" }]);
      expect(okCard(overrides).hiddenLines).toBe(0);
    });
  }
});

describe("search cards that keep their own summary", () => {
  test("AC-14 keeps the Read card's line count", () => {
    expect(okCard({ name: "Read", input: { path: "a.ts" }, preview: "a\nb" }).summary).toEqual([
      { text: "Read 2 lines", tone: "muted" },
    ]);
  });

  test("AC-13 clips one over-wide match line to a single row inside the width", () => {
    const entry = toolEntry({ name: "Grep", input: { pattern: "x" }, preview: "x".repeat(200) });
    const lines = layoutTranscript([entry], { width: WIDTH, theme, expanded: false });
    // The header, then exactly one result row: the clipped line, not a wrapped paragraph.
    expect(lines).toHaveLength(2);
    const result = lines[1];
    if (result === undefined) throw new Error("the card drew no result row");
    const text = plainText(result);
    expect(text.endsWith("…")).toBe(true);
    expect(displayWidth(text)).toBeLessThanOrEqual(WIDTH);
  });
});
