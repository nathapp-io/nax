/**
 * Error cards (chat-transcript-readability US-004).
 *
 * A failed tool card used to show only its first non-empty preview line, so a failed
 * `cat ledger.md` read `exit 1` while the cause — `cat: ledger.md: No such file or directory`
 * — was dropped, and nothing said more lines existed. The card now shows the first non-empty
 * line in danger, then a bounded preview of the error output (`tool-card-error.ts`), and its
 * collapse count says how many lines ctrl+o would reveal.
 *
 * These cases go through `toolCardModel` and `layoutTranscript` rather than the helper, because
 * the seam under test is the card's own summary and the hint the layout draws under it.
 */
import { describe, expect, test } from "bun:test";
import { toolResultPreview } from "@nathapp/nax-agent";
import type { ResolvedRule } from "@/context/rules/rule-set";
import { buildRuleDeliveryText } from "@/prompts";
import { layoutTranscript } from "@/tui/chat/layout";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The theme the layout cases draw with: Unicode glyphs, so `⎿` and `…`. */
const theme = resolveChatTheme({ env: {}, colorLevel: 3 });
/** The byte cap nax-agent applies to a preview; a result that reaches it was cut short. */
const PREVIEW_CAP_BYTES = 4096;
/** The counted marker shape: both byte counts, no spill path. */
const COUNTED_MARKER = "... [truncated: showing 5 of 9 bytes]";
/** The row a counted marker becomes. */
const COUNTED_ROW = "… truncated · showing 5 of 9 bytes";
/** The bare marker shape, and the row it becomes. */
const BARE_MARKER = "... [truncated]";
const BARE_ROW = "… truncated";
/** What an error card says when its preview holds nothing. */
const FAILED_ROW = { text: "failed", tone: "danger" } as const;

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "Bash",
    input: { command: "cat ledger.md" },
    startedAt: AT,
    endedAt: AT,
    status: "error",
    children: [],
    ...overrides,
  };
}

/** The card of one failed entry, collapsed unless `expanded`. */
function errorCard(overrides: Partial<ToolEntry> = {}, expanded = false): ReturnType<typeof toolCardModel> {
  return toolCardModel(toolEntry(overrides), { expanded });
}

/** The summary texts of one card. */
function texts(model: ReturnType<typeof toolCardModel>): readonly string[] {
  return model.summary.map((line) => line.text);
}

/** A preview whose lines are separated by real newlines, as a tool result's are. */
function previewOf(...lines: readonly string[]): string {
  return lines.join("\n");
}

/** A preview of `lines` lines of `e` that reaches the byte cap and carries no marker line. */
function cappedPreview(lines: number): string {
  const rows = Array.from({ length: lines }, () => "e".repeat(PREVIEW_CAP_BYTES / lines));
  return rows.join("\n");
}

/** A transcript of one entry laid out at `width`, collapsed unless `expanded`. */
function layoutOf(entry: ToolEntry, width: number, expanded = false): readonly string[] {
  return layoutTranscript([entry], { width, theme, expanded }).map(plainText);
}

/** A `ResolvedRule` with only the fields the delivery text reads. */
function resolvedRule(ruleId: string, content: string): ResolvedRule {
  return { fileName: `${ruleId}.md`, content, ruleId, source: "repo", displayPath: `.nax/rules/${ruleId}.md` };
}

/**
 * The write-mode rule delivery text nax hands back when it holds a Write or Edit: the path,
 * one `### <id> (<path>)` block per delivered rule, then the retry sentence (US-002).
 */
function holdText(path: string, delivered: readonly string[], listedOnly: readonly string[] = []): string {
  return buildRuleDeliveryText({
    path,
    delivered: delivered.map((ruleId) => resolvedRule(ruleId, `${ruleId} body line\n`)),
    listedOnly: listedOnly.map((ruleId) => resolvedRule(ruleId, `${ruleId} body\n`)),
    mode: "write",
  });
}

/** The non-blank lines of a text by the card's own rule: what a held card counts as withheld. */
function nonBlankLines(text: string): number {
  return text.split("\n").filter((line) => line.trim() !== "").length;
}

/** The card of a held Write: the failed result a Rule delivery leaves behind. */
function writeCard(overrides: Partial<ToolEntry> = {}, expanded = false): ReturnType<typeof toolCardModel> {
  return errorCard({ name: "Write", input: { path: "src/a.ts", content: "x\n" }, ...overrides }, expanded);
}

describe("error card output rows", () => {
  test("AC-1 shows the first line in danger, then the cause the card used to drop", () => {
    const model = errorCard({ preview: previewOf("exit 1", "", "cat: ledger.md: No such file or directory", "") });
    expect(model.summary).toEqual([
      { text: "exit 1", tone: "danger" },
      { text: "cat: ledger.md: No such file or directory", tone: "plain", clip: true },
    ]);
  });

  test("AC-2 withholds nothing when the error output fits the collapsed preview", () => {
    const model = errorCard({ preview: previewOf("exit 1", "", "cat: ledger.md: No such file or directory", "") });
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-3 shows the first three following lines after the danger row", () => {
    const model = errorCard({ preview: previewOf("exit 2", "e1", "e2", "e3", "e4", "e5") });
    expect(texts(model)).toEqual(["exit 2", "e1", "e2", "e3"]);
  });

  test("AC-4 counts the non-blank error lines the collapse withholds, never the danger row", () => {
    const model = errorCard({ preview: previewOf("exit 2", "e1", "e2", "e3", "e4", "e5") });
    expect(model.hiddenLines).toBe(2);
  });

  test("AC-5 keeps blank and unclipped rows when expanded", () => {
    const model = errorCard({ preview: previewOf("exit 1", "", "err") }, true);
    expect(model.summary).toEqual([
      { text: "exit 1", tone: "danger" },
      { text: "", tone: "plain" },
      { text: "err", tone: "plain" },
    ]);
  });

  test("AC-6 says failed when the error carries no preview", () => {
    expect(errorCard({ preview: undefined }).summary).toEqual([FAILED_ROW]);
  });

  test("AC-7 says failed when the preview is blank", () => {
    expect(errorCard({ preview: previewOf("", "   ", "") }).summary).toEqual([FAILED_ROW]);
  });

  test("AC-8 reads the marker-free output, then the counted truncation row", () => {
    const model = errorCard({ preview: previewOf("exit 1", COUNTED_MARKER, "err") });
    expect(texts(model)).toEqual(["exit 1", "err", COUNTED_ROW]);
  });

  test("AC-9 shows a provider tool's error output too", () => {
    const model = errorCard({
      name: "nax-agents__run",
      input: { agent: "general" },
      preview: "agent failed\nreason one",
    });
    expect(texts(model)).toEqual(["agent failed", "reason one"]);
  });

  test("AC-10 says failed, then the bare row, when the result was only a marker", () => {
    expect(texts(errorCard({ preview: BARE_MARKER }))).toEqual(["failed", BARE_ROW]);
  });

  test("AC-11 keeps the first row of a marker-only error in danger", () => {
    expect(errorCard({ preview: BARE_MARKER }).summary[0]?.tone).toBe("danger");
  });

  test("AC-12 ends with the truncation row when the error output filled the byte cap", () => {
    const preview = cappedPreview(64);
    expect(Buffer.byteLength(preview, "utf8")).toBeGreaterThanOrEqual(PREVIEW_CAP_BYTES);
    expect(errorCard({ preview }).summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });

  test("B1 ends with the truncation row when the cap cut the output inside a multibyte codepoint", () => {
    const preview = toolResultPreview("日".repeat(2000));
    expect(Buffer.byteLength(preview, "utf8")).toBe(PREVIEW_CAP_BYTES - 1);
    expect(errorCard({ preview }).summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });

  test("counts no truncation row and no danger row as withheld output", () => {
    const model = errorCard({ preview: previewOf("exit 2", "e1", "e2", "e3", "e4", "e5", COUNTED_MARKER) });
    expect(texts(model)).toEqual(["exit 2", "e1", "e2", "e3", COUNTED_ROW]);
    expect(model.hiddenLines).toBe(2);
  });

  test("draws no summary for a failed call that is still running", () => {
    const model = errorCard({ status: "running", endedAt: undefined, preview: previewOf("exit 2", "e1") });
    expect(model.summary).toEqual([]);
    expect(model.hiddenLines).toBe(0);
  });
});

describe("layoutTranscript error cards", () => {
  test("AC-13 advertises the withheld error lines under the last row it draws", () => {
    const rows = layoutOf(toolEntry({ preview: previewOf("exit 2", "e1", "e2", "e3", "e4", "e5") }), 80);
    const lastShown = rows.findIndex((row) => row.endsWith("e3"));
    expect(lastShown).toBeGreaterThan(-1);
    expect(rows[lastShown + 1]?.endsWith("+2 lines (ctrl+o to expand)")).toBe(true);
  });
});

describe("held rule-delivery cards (US-002)", () => {
  const delivery = holdText("src/a.ts", ["cli", "common"]);
  /** A rule body long enough that the delivery text alone fills nax-agent's preview byte cap. */
  const longBody = Array.from({ length: 400 }, (_, index) => `body line ${index}`).join("\n");
  const cutDelivery = buildRuleDeliveryText({
    path: "src/a.ts",
    delivered: [resolvedRule("cli", `${longBody}\n`), resolvedRule("common", "common body line\n")],
    listedOnly: [],
    mode: "write",
  });
  /** That delivery with the truncation marker nax-agent's cut leaves at the end. */
  const cutPreview = `${cutDelivery}${COUNTED_MARKER}`;

  test("AC-7 collapses a held Write to one danger row naming the rules", () => {
    expect(writeCard({ preview: delivery }).summary).toEqual([
      { text: "held for project rules: cli, common", tone: "danger" },
    ]);
  });

  test("AC-8 withholds every non-blank delivery line, the row the collapse replaced included", () => {
    expect(nonBlankLines(delivery)).toBe(6);
    expect(writeCard({ preview: delivery }).hiddenLines).toBe(6);
  });

  test("AC-9 collapses a held Edit to the row naming its one rule", () => {
    const model = errorCard({
      name: "Edit",
      input: { path: "src/a.ts", old_string: "a", new_string: "b" },
      preview: holdText("src/a.ts", ["cli"]),
    });
    expect(model.summary).toEqual([{ text: "held for project rules: cli", tone: "danger" }]);
  });

  test("AC-10 expanded draws every delivery line, its first as the danger row", () => {
    const model = writeCard({ preview: delivery }, true);
    expect(texts(model)).toEqual(delivery.split("\n").slice(0, -1));
    expect(model.summary[0]).toEqual({ text: "Rules that apply to src/a.ts:", tone: "danger" });
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-11 a hold whose rule headings are all gone says only that the write was held", () => {
    expect(writeCard({ preview: "Rules that apply to a.ts:" }).summary).toEqual([
      { text: "held for project rules", tone: "danger" },
    ]);
  });

  test("AC-12 an error that is not a rule hold draws as it did before", () => {
    const model = errorCard({ preview: previewOf("exit 1", "cat: x: No such file") });
    expect(model.summary).toEqual([
      { text: "exit 1", tone: "danger" },
      { text: "cat: x: No such file", tone: "plain", clip: true },
    ]);
  });

  test("AC-13 a cut held result names the rules it still carries, then the truncation row", () => {
    expect(Buffer.byteLength(cutPreview, "utf8")).toBeGreaterThanOrEqual(PREVIEW_CAP_BYTES);
    expect(writeCard({ preview: cutPreview }).summary).toEqual([
      { text: "held for project rules: cli, common", tone: "danger" },
      { text: COUNTED_ROW, tone: "muted" },
    ]);
  });

  test("AC-14 a cut held result withholds the delivery lines before the marker, never the marker", () => {
    expect(nonBlankLines(cutDelivery)).toBe(405);
    expect(writeCard({ preview: cutPreview }).hiddenLines).toBe(405);
  });
});
