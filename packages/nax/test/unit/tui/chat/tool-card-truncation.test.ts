/**
 * Truncated tool results in a card (chat-transcript-readability US-002).
 *
 * When nax-agent truncated a result for the model, the marker line it appended is drawn in
 * the card as if it were output — and the JSON it cut no longer parses, so a `nax jobs ·
 * list` card showed raw minified text. The card now reads the marker-free body
 * (`result-truncation.ts`) and ends the result with one muted truncation row, which the
 * collapse count does not include.
 *
 * `tool-card.test.ts` and `tool-card-provider.test.ts` are both close to their size limits,
 * so these cases live here. They go through `toolCardModel` rather than the leaves, because
 * the seam under test is the card's own summary.
 */
import { describe, expect, test } from "bun:test";
import { applyModelTruncationPolicy, TOOL_RESULT_PREVIEW_BYTES, toolResultPreview } from "@nathapp/nax-agent";
import { withTempDir } from "@test/helpers";
import { toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The widest marker shape: the spill path, then both byte counts. */
const SPILL_MARKER =
  "... [truncated: full output at .nax/scratchpad/spill/x.txt (open with Read or ScratchpadRead); showing 5 of 9 bytes]";
/** The counted shape: both counts, no path. */
const COUNTED_MARKER = "... [truncated: showing 10 of 20 bytes]";
/** The bare shape: neither a path nor a count. */
const BARE_MARKER = "... [truncated]";
/** The row a counted marker becomes. */
const COUNTED_ROW = "… truncated · showing 10 of 20 bytes";
/** The row a marker with no counts becomes. */
const BARE_ROW = "… truncated";

/** A provider result of two long lines: over the per-line cap, so nax-agent spills it and marks it. */
const SPILLED_RESULT = `${"a".repeat(2500)}\n${"b".repeat(2500)}`;

/** The preview of a multibyte result the cap cut: one byte under it, at the codepoint backoff. */
const MULTIBYTE_PREVIEW = toolResultPreview("日".repeat(2000));

/** The preview of a multibyte JSON result the cap cut, mid-string in its second field. */
const MULTIBYTE_JSON_PREVIEW = toolResultPreview(JSON.stringify({ a: 1, b: "日".repeat(2000) }));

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

/** A Bash call whose preview is `lines`, joined the way a result's lines are. */
function bashPreview(...lines: readonly string[]): string {
  return lines.join("\n");
}

describe("truncated Bash result cards", () => {
  test("AC-9 draws the marker-free result lines, then the counted truncation row", () => {
    const model = card({ preview: bashPreview("exit 0", COUNTED_MARKER, "l1", "l2") });
    expect(texts(model)).toEqual(["exit 0", "l1", "l2", COUNTED_ROW]);
  });

  test("AC-10 ends with one muted row carrying no clip flag", () => {
    const model = card({ preview: bashPreview("exit 0", COUNTED_MARKER, "l1", "l2") });
    expect(model.summary.at(-1)).toEqual({ text: COUNTED_ROW, tone: "muted" });
  });

  test("AC-11 counts the body lines the collapse withholds, never the truncation row", () => {
    const model = card({ preview: bashPreview(BARE_MARKER, "l1", "l2", "l3", "l4", "l5") });
    expect(texts(model)).toEqual(["l1", "l2", "l3", BARE_ROW]);
    expect(model.hiddenLines).toBe(2);
  });

  test("AC-16 lists the command, then the marker-free result and the row, when expanded", () => {
    const model = card({ input: { command: "ls" }, preview: bashPreview("l1", BARE_MARKER) }, true);
    expect(texts(model)).toEqual(["$ ls", "l1", BARE_ROW]);
  });

  test("AC-17 says Done before the truncation row when the result was only a marker", () => {
    const model = card({ input: {}, preview: BARE_MARKER });
    expect(texts(model)).toEqual(["Done", BARE_ROW]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-17 keeps the Done row after an expanded card's command rows", () => {
    const model = card({ input: { command: "ls" }, preview: BARE_MARKER }, true);
    expect(texts(model)).toEqual(["$ ls", "Done", BARE_ROW]);
  });

  test("keeps every truncated result line unclipped when expanded", () => {
    const model = card({ input: {}, preview: bashPreview("l1", COUNTED_MARKER) }, true);
    expect(model.summary).toEqual([
      { text: "l1", tone: "plain" },
      { text: COUNTED_ROW, tone: "muted" },
    ]);
  });

  test("leaves a result with no marker exactly as it was", () => {
    const model = card({ preview: "exit 0\nl1" });
    expect(texts(model)).toEqual(["exit 0", "l1"]);
    expect(model.summary.every((line) => line.tone === "plain")).toBe(true);
  });
});

describe("truncated provider result cards", () => {
  test("AC-12 draws the result's own lines, then the counted row, and never the spill path", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: `alpha\nbeta\n${SPILL_MARKER}` });
    expect(texts(model)).toEqual(["alpha", "beta", "… truncated · showing 5 of 9 bytes"]);
  });

  test("AC-13 names no spill file anywhere in the card", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: `alpha\nbeta\n${SPILL_MARKER}` });
    expect(model.summary.some((line) => line.text.includes(".nax/scratchpad/spill"))).toBe(false);
  });

  test("AC-14 reads a complete JSON result as fields, with no truncation row", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: '{"state":"running"}' });
    expect(texts(model)).toEqual(["state: running"]);
    expect(model.summary.every((line) => line.tone === "plain")).toBe(true);
  });

  test("AC-15 says Done, then the bare row, when the result was only a marker", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: BARE_MARKER });
    expect(texts(model)).toEqual(["Done", BARE_ROW]);
    expect(model.hiddenLines).toBe(0);
  });

  test("counts the field lines a collapse withholds, never the truncation row", () => {
    const preview = `{"a":"1","b":"2","c":"3","d":"4","e":"5"}\n${BARE_MARKER}`;
    const model = card({ name: "nax-jobs__list", input: {}, preview });
    expect(texts(model)).toEqual(["a: 1", "b: 2", "c: 3", BARE_ROW]);
    expect(model.hiddenLines).toBe(2);
  });
});

describe("output whose last line only looks like a marker", () => {
  /** The finding's case: ordinary output, then a line that merely starts like a marker. */
  const LOOKALIKE = "normal output\n... [truncated text is documented here";

  test("B3 keeps every line of an expanded Bash result and invents no truncation row", () => {
    const model = card({ input: { command: "cat notes.md" }, preview: LOOKALIKE }, true);
    expect(texts(model)).toEqual(["$ cat notes.md", "normal output", "... [truncated text is documented here"]);
    expect(texts(model)).not.toContain(BARE_ROW);
    expect(model.hiddenLines).toBe(0);
  });

  test("B3 draws the whole short result of a collapsed card, unclipped by a guess", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: LOOKALIKE });
    expect(texts(model)).toEqual(["normal output", "... [truncated text is documented here"]);
    expect(model.summary.every((line) => line.tone === "plain")).toBe(true);
  });

  test("B3 leaves a preview the producer kept whole exactly as it came", () => {
    expect(toolResultPreview(LOOKALIKE)).toBe(LOOKALIKE);
    const model = card({ preview: toolResultPreview(LOOKALIKE) });
    expect(texts(model)).toEqual(["normal output", "... [truncated text is documented here"]);
  });
});

describe("a spilled result the preview cap then cut", () => {
  test("B2 draws one truncation row and never the spill path the cap left behind", async () => {
    const preview = await withTempDir(async (root) =>
      toolResultPreview(
        await applyModelTruncationPolicy(SPILLED_RESULT, { toolName: "acme__get", callId: "c1", root }),
      ),
    );
    // The premise: nax-agent named the spill file, and the display cap cut the marker in half.
    expect(preview).toContain(".nax/scratchpad/spill");
    expect(preview.endsWith("]")).toBe(false);
    const model = card({ name: "nax-jobs__list", input: {}, preview });
    expect(texts(model).filter((text) => text.includes(".nax/scratchpad/spill"))).toEqual([]);
    expect(texts(model).filter((text) => text.startsWith(BARE_ROW))).toHaveLength(1);
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });
});

describe("a result the preview cap cut inside a multibyte codepoint", () => {
  test("B1 counts a multibyte preview that lands one byte under the cap as filled", () => {
    expect(Buffer.byteLength(MULTIBYTE_PREVIEW, "utf8")).toBe(TOOL_RESULT_PREVIEW_BYTES - 1);
  });

  test("B1 ends a capped Bash result with the truncation row", () => {
    const model = card({ preview: MULTIBYTE_PREVIEW });
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });

  test("B1 repairs a capped multibyte provider result and ends it with the row", () => {
    const model = card({ name: "nax-jobs__list", input: {}, preview: MULTIBYTE_JSON_PREVIEW });
    expect(texts(model).filter((text) => text.includes("日"))).toEqual([]);
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });
});
