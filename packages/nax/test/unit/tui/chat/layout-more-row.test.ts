/**
 * A cut-short collapsed card ends with one more-row (chat-results-display US-003).
 *
 * A result nax-agent cut short ends its summary with `truncationRow`'s `… truncated · showing
 * X of Y bytes`, and a collapsed card that withholds lines then drew a second row under it:
 * `… +N lines (ctrl+o to expand)`. Two "more" rows for one withheld tail (F25). The card model
 * now says when its last summary line is that truncation row (`endsInTruncationRow`), and the
 * layout folds it into the hidden-lines row instead of drawing both.
 *
 * `layout.test.ts` (790) and `tool-card.test.ts` (724) are both close to their size limits, so
 * these cases live here. They enter at `toolCardModel` and at `layoutTranscript`, the transcript's
 * outermost layout entry point, rather than through the leaves: the seam under test is the field
 * the model sets and the row the layout draws from it.
 */
import { describe, expect, test } from "bun:test";
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";
import type { ResolvedRule } from "@/context/rules/rule-set";
import { buildRuleDeliveryText } from "@/prompts";
import { layoutTranscript } from "@/tui/chat/layout";
import { cardIndent } from "@/tui/chat/layout-lines";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The default (Unicode) theme every layout case below draws with, so `…` is U+2026. */
const theme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** The width the layout cases draw at: wide enough that no row of a card here wraps. */
const WIDTH = 100;
/** Where a card's later summary rows and its hidden row start. */
const INDENT = cardIndent(theme);
/** The ellipsis a hidden row opens with, from the theme. */
const ELLIPSIS = theme.glyphs.ellipsis;
/** What a collapsed card's hidden row promises, after its `+N lines `. */
const HINT = "lines (ctrl+o to expand)";
/** The counted marker shape, and the row it becomes. */
const COUNTED_MARKER = "... [truncated: showing 10 of 20 bytes]";
const COUNTED_ROW = "… truncated · showing 10 of 20 bytes";
/** The bare marker shape, and the row it becomes. */
const BARE_MARKER = "... [truncated]";
const BARE_ROW = "… truncated";

/** Five Bash result lines: a collapsed card shows the first three and withholds the other two. */
const FIVE_LINES = ["l1", "l2", "l3", "l4", "l5"] as const;
/** The same five lines, with the marker nax-agent appends when it cut the result short. */
const CUT_BASH = [...FIVE_LINES, COUNTED_MARKER].join("\n");
/** Five answer lines for a subagent, then the counted marker of a cut-short result. */
const ANSWER_LINES = ["answer one", "answer two", "answer three", "answer four", "answer five"] as const;
const CUT_ANSWER = [...ANSWER_LINES, "... [truncated: showing 9 of 40 bytes]"].join("\n");
/** A provider result of five fields, cut short without counts. */
const CUT_PROVIDER = `{"a":"1","b":"2","c":"3","d":"4","e":"5"}\n${BARE_MARKER}`;
/** A failed Bash result: the exit line, five output lines and the counted marker of a cut result. */
const CUT_ERROR = ["exit 2", "e1", "e2", "e3", "e4", "e5", "... [truncated: showing 5 of 9 bytes]"].join("\n");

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

/** The card of one entry, collapsed unless `expanded`. */
function card(overrides: Partial<ToolEntry> = {}, expanded = false): ReturnType<typeof toolCardModel> {
  return toolCardModel(toolEntry(overrides), { expanded });
}

/** The summary texts of one card. */
function texts(model: ReturnType<typeof toolCardModel>): readonly string[] {
  return model.summary.map((line) => line.text);
}

/** A transcript of one entry laid out at `WIDTH`, collapsed unless `expanded`. */
function rowsOf(entry: ToolEntry, expanded = false): readonly string[] {
  return layoutTranscript([entry], { width: WIDTH, theme, expanded }).map(plainText);
}

/** The last row of one card, which is the row a fold changes. */
function lastRow(entry: ToolEntry, expanded = false): string | undefined {
  return rowsOf(entry, expanded).at(-1);
}

/** A row's text with the card indent removed: what the card itself says on that row. */
function afterIndent(row: string | undefined): string | undefined {
  return row?.startsWith(INDENT) === true ? row.slice(INDENT.length) : row;
}

/** The hidden row a folded card draws, whose count and truncation the case supplies. */
function foldedRow(count: number, truncation: string): string {
  return `${INDENT}${ELLIPSIS} +${count} ${HINT} · ${truncation}`;
}

/** A `ResolvedRule` with only the fields the delivery text reads. */
function resolvedRule(ruleId: string, content: string): ResolvedRule {
  return { fileName: `${ruleId}.md`, content, ruleId, source: "repo", displayPath: `.nax/rules/${ruleId}.md` };
}

describe("toolCardModel: a card whose summary ends with the truncation row", () => {
  test("AC-1 sets endsInTruncationRow for a collapsed Bash result cut short by a counted marker", () => {
    expect(card({ preview: CUT_BASH }).endsInTruncationRow).toBe(true);
  });

  test("AC-2 has no endsInTruncationRow field for a Bash result nax-agent kept whole", () => {
    const model = card({ preview: "l1\nl2" });
    expect(model.endsInTruncationRow).toBeUndefined();
    expect("endsInTruncationRow" in model).toBe(false);
  });

  test("AC-3 sets it for a collapsed failed Bash card whose output was cut short", () => {
    expect(card({ status: "error", preview: CUT_ERROR }).endsInTruncationRow).toBe(true);
  });

  test("AC-4 sets it for a collapsed agent card whose answer was cut short", () => {
    expect(
      card({ name: "nax-agents__run", input: { agent: "general" }, preview: CUT_ANSWER }).endsInTruncationRow,
    ).toBe(true);
  });

  test("AC-5 sets it for a collapsed provider card cut short without counts", () => {
    expect(card({ name: "nax-jobs__list", input: {}, preview: CUT_PROVIDER }).endsInTruncationRow).toBe(true);
  });

  test("AC-6 keeps `… truncated` as the last summary line of that provider card", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: CUT_PROVIDER });
    expect(texts(model).at(-1)).toBe(BARE_ROW);
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });

  test("AC-19 has no endsInTruncationRow field for a Read card, which draws no truncation row", () => {
    const model = card({ name: "Read", input: { path: "a.ts" }, preview: `a\nb\n${BARE_MARKER}` });
    expect(model.endsInTruncationRow).toBeUndefined();
    expect("endsInTruncationRow" in model).toBe(false);
  });
});

describe("layoutTranscript: the truncation row folded into the hidden row", () => {
  test("AC-7 folds the counted row into the hidden row of a cut collapsed Bash card", () => {
    expect(lastRow(toolEntry({ preview: CUT_BASH }))).toBe(foldedRow(2, "truncated · showing 10 of 20 bytes"));
  });

  test("AC-8 draws no separate truncation row once it is folded", () => {
    const rows = rowsOf(toolEntry({ preview: CUT_BASH })).map(afterIndent);
    expect(rows).not.toContain(COUNTED_ROW);
  });

  test("AC-9 folds a bare truncation row into the hidden row of a provider card", () => {
    const entry = toolEntry({ name: "nax-jobs__list", input: {}, preview: CUT_PROVIDER });
    expect(lastRow(entry)).toBe(foldedRow(2, "truncated"));
  });

  test("AC-10 folds a failed Bash card's counted row into its own hidden row", () => {
    const entry = toolEntry({ status: "error", preview: CUT_ERROR });
    expect(lastRow(entry)).toBe(foldedRow(2, "truncated · showing 5 of 9 bytes"));
  });

  test("AC-18 folds an agent card's counted row into its hidden row", () => {
    const entry = toolEntry({ name: "nax-agents__run", input: { agent: "general" }, preview: CUT_ANSWER });
    expect(lastRow(entry)).toBe(foldedRow(2, "truncated · showing 9 of 40 bytes"));
  });

  test("AC-11 keeps the truncation row as the last row when the card withholds nothing", () => {
    // The flag is set (the summary does end in the truncation row); the fold needs withheld lines.
    expect(card({ preview: `l1\n${COUNTED_MARKER}` }).endsInTruncationRow).toBe(true);
    expect(lastRow(toolEntry({ preview: `l1\n${COUNTED_MARKER}` }))).toBe(`${INDENT}${COUNTED_ROW}`);
  });

  test("AC-12 draws no hidden row for a cut card that withholds nothing", () => {
    const rows = rowsOf(toolEntry({ preview: `l1\n${COUNTED_MARKER}` }));
    expect(rows.filter((row) => row.includes(HINT))).toEqual([]);
  });

  test("AC-13 keeps the truncation row as the last row of an expanded card", () => {
    // Expanded, the card withholds nothing, so the flag is set yet nothing is folded.
    expect(card({ preview: CUT_BASH }, true).endsInTruncationRow).toBe(true);
    expect(card({ preview: CUT_BASH }, true).hiddenLines).toBe(0);
    expect(lastRow(toolEntry({ preview: CUT_BASH }), true)).toBe(`${INDENT}${COUNTED_ROW}`);
  });

  test("AC-14 draws no hidden row for an expanded card", () => {
    expect(rowsOf(toolEntry({ preview: CUT_BASH }), true).filter((row) => row.includes(HINT))).toEqual([]);
  });

  test("AC-15 draws the plain hidden row alone for a card that was not cut short", () => {
    expect(lastRow(toolEntry({ preview: FIVE_LINES.join("\n") }))).toBe(`${INDENT}${ELLIPSIS} +2 ${HINT}`);
  });
});

describe("layoutTranscript: a held Write whose delivery was cut short", () => {
  /** A rule body long enough that the delivery text alone passes nax-agent's preview byte cap. */
  const longBody = Array.from({ length: 400 }, (_, index) => `body line ${index}`).join("\n");
  /** The write-mode delivery for one rule, cut the way the cap cuts it. */
  const cutDelivery = buildRuleDeliveryText({
    path: "src/a.ts",
    delivered: [resolvedRule("cli", `${longBody}\n`)],
    listedOnly: [],
    mode: "write",
  });
  /** That delivery plus the marker line nax-agent's cut leaves behind. */
  const cutPreview = `${cutDelivery}${BARE_MARKER}`;
  /** How many non-blank delivery lines the held card counts as withheld. */
  const withheld = cutDelivery.split("\n").filter((line) => line.trim() !== "").length;

  /** A held Write: the failed result a write-mode rule delivery leaves behind. */
  function heldWrite(): ToolEntry {
    return toolEntry({
      name: "Write",
      input: { path: "src/a.ts", content: "x\n" },
      status: "error",
      preview: cutPreview,
    });
  }

  test("AC-16 sets endsInTruncationRow for a held Write whose delivery was cut short", () => {
    expect(Buffer.byteLength(cutDelivery, "utf8")).toBeGreaterThanOrEqual(TOOL_RESULT_PREVIEW_BYTES);
    expect(toolCardModel(heldWrite(), { expanded: false }).endsInTruncationRow).toBe(true);
  });

  test("AC-17 draws the danger row, then one folded hidden row as the last row", () => {
    const rows = rowsOf(heldWrite());
    const danger = rows.findIndex((row) => row.endsWith("held for project rules: cli"));
    expect(danger).toBeGreaterThan(-1);
    const last = rows.at(-1);
    expect(last?.startsWith(`${INDENT}${ELLIPSIS} +`)).toBe(true);
    expect(last?.endsWith(` ${HINT} · truncated`)).toBe(true);
    expect(last).toBe(foldedRow(withheld, "truncated"));
    expect(rows.indexOf(last ?? "")).toBe(danger + 1);
  });
});
