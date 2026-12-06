/**
 * Provider tool result cards (US-003).
 *
 * A provider tool's finished call no longer collapses to the single word `Done` or to one
 * minified row: its result reads as `key: value` fields (`tool-result-fields.ts`), three of
 * them while collapsed and clipped to one row each, with the rest counted. A result that is
 * not JSON keeps its own lines, an empty one still says `Done`, and the Agent and Skill cards
 * keep the summaries they had. `tool-card.test.ts` is close to its size limit, so these cases
 * live here; the layout seam cases go through `layoutTranscript`, the entry point the chat
 * view draws from, rather than mocking the two upstream helpers.
 */
import { describe, expect, test } from "bun:test";
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";
import { SKILL_BASE_DIR_PREFIX } from "@/resources";
import { layoutTranscript } from "@/tui/chat/layout";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { PROVIDER_PREVIEW_LINES, toolCardModel } from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The theme the seam cases draw with: Unicode glyphs, so `⎿`, `⏺` and `…`. */
const theme = resolveChatTheme({ env: {}, colorLevel: 3 });

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "acme__get",
    input: {},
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

/** A transcript of one entry laid out at `width`, collapsed unless `expanded`. */
function layoutOf(entry: ToolEntry, width: number, expanded = false): readonly string[] {
  return layoutTranscript([entry], { width, theme, expanded }).map(plainText);
}

/** Five string fields: a collapsed card shows the first three and counts the rest. */
const FIVE_FIELDS = '{"a":"1","b":"2","c":"3","d":"4","e":"5"}';

/** One field whose value is 120 characters with no space in it: too wide for any row here. */
const LONG_LOG = JSON.stringify({ log: "x".repeat(120) });

/** A pretty-printed result cut short by the 4096-byte preview cap: not parseable as a whole. */
const CAPPED_PRETTY = JSON.stringify({ a: 1, b: 2, log: "x".repeat(5000) }, null, 2).slice(0, 4096);

/** A minified result cut short by the same cap. */
const CAPPED_MINIFIED = JSON.stringify({ log: "x".repeat(5000) }).slice(0, 4096);

describe("provider field preview", () => {
  test("AC-1 shows the first three fields and counts the rest", () => {
    const model = card({ name: "nax-jobs__list", preview: FIVE_FIELDS });
    expect(PROVIDER_PREVIEW_LINES).toBe(3);
    expect(texts(model)).toEqual(["a: 1", "b: 2", "c: 3"]);
    expect(model.hiddenLines).toBe(2);
  });

  test("AC-2 draws every collapsed summary line plain and clipped", () => {
    const model = card({ name: "nax-jobs__list", preview: FIVE_FIELDS });
    expect(model.summary).toEqual([
      { text: "a: 1", tone: "plain", clip: true },
      { text: "b: 2", tone: "plain", clip: true },
      { text: "c: 3", tone: "plain", clip: true },
    ]);
  });

  test("AC-3 expanded shows every field unclipped and hides none", () => {
    const model = card({ name: "nax-jobs__list", preview: FIVE_FIELDS }, true);
    expect(texts(model)).toEqual(["a: 1", "b: 2", "c: 3", "d: 4", "e: 5"]);
    expect(model.hiddenLines).toBe(0);
    expect(model.summary.some((line) => line.clip === true)).toBe(false);
  });

  test("AC-4 shows a non-JSON result's own lines, clipped, with none hidden", () => {
    const model = card({ preview: "alpha\nbeta" });
    expect(model.summary).toEqual([
      { text: "alpha", tone: "plain", clip: true },
      { text: "beta", tone: "plain", clip: true },
    ]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-5 counts the result lines a collapse withholds", () => {
    const model = card({ preview: "one\ntwo\nthree\nfour" });
    expect(texts(model)).toEqual(["one", "two", "three"]);
    expect(model.hiddenLines).toBe(1);
  });
});

describe("provider result fallbacks", () => {
  test("AC-6 says Done for an empty result", () => {
    const model = card({ preview: "" });
    expect(model.summary).toEqual([{ text: "Done", tone: "muted" }]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-7 summarises a Skill card's result as a line count, not its fields", () => {
    const model = card({ name: "nax-skills__load", preview: '{"a":"1"}' });
    expect(model.summary).toEqual([{ text: "Loaded 1 line", tone: "muted" }]);
  });

  test("a Skill card's summary leaves out the base-directory header", () => {
    const preview = `${SKILL_BASE_DIR_PREFIX}/home/u/.claude/skills/review\n\n# Review\nstep one\nstep two\n`;
    const model = card({ name: "nax-skills__load", preview });
    expect(texts(model)).toEqual(["Loaded 3 lines"]);
  });

  test("a Skill card counts a reference file's lines as they are", () => {
    const model = card({ name: "nax-skills__load", input: { name: "review", file: "a.md" }, preview: "one\ntwo" });
    expect(texts(model)).toEqual(["Loaded 2 lines"]);
  });

  test.each([
    ["exactly fills", 0, "Loaded 2+ lines"],
    ["sits inside the cap's codepoint backoff", 3, "Loaded 2+ lines"],
    ["is clear of the cap", 4, "Loaded 2 lines"],
  ])("a Skill card whose result %s the byte cap marks its count accordingly", (_name, short, expected) => {
    const head = `${SKILL_BASE_DIR_PREFIX}/d\n\nline one\n`;
    const preview = `${head}${"x".repeat(TOOL_RESULT_PREVIEW_BYTES - head.length - short)}`;
    expect(Buffer.byteLength(preview, "utf8")).toBe(TOOL_RESULT_PREVIEW_BYTES - short);
    expect(texts(card({ name: "nax-skills__load", preview }))).toEqual([expected]);
  });

  test("a Skill reference file that starts like the header is counted whole", () => {
    const preview = `${SKILL_BASE_DIR_PREFIX}/d\n\nbody`;
    const model = card({ name: "nax-skills__load", input: { name: "review", file: "a.md" }, preview });
    expect(texts(model)).toEqual(["Loaded 3 lines"]);
  });

  test("a Skill card with no result text says Done", () => {
    expect(texts(card({ name: "nax-skills__load", preview: "" }))).toEqual(["Done"]);
  });

  test("AC-8 keeps a failed call's first error line in danger", () => {
    const model = card({ status: "error", preview: '{"error":"boom"}' });
    expect(model.summary).toEqual([{ text: '{"error":"boom"}', tone: "danger" }]);
  });

  test("repairs a pretty-printed result the byte cap cut short into fields", () => {
    const model = card({ preview: CAPPED_PRETTY });
    expect(texts(model)).toEqual(["a: 1", "b: 2", "… truncated"]);
    expect(model.summary.at(-1)).toEqual({ text: "… truncated", tone: "muted" });
    expect(model.hiddenLines).toBe(0);
  });

  test.each(['"ok"', "42", "true", "null"])("AC-14 treats the JSON scalar %s as text", (scalar) => {
    const model = card({ preview: scalar });
    expect(model.summary).toEqual([{ text: scalar, tone: "plain", clip: true }]);
  });

  test("AC-15 says Done for a whitespace-only result", () => {
    const model = card({ preview: " \n \t " });
    expect(model.summary).toEqual([{ text: "Done", tone: "muted" }]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-16 draws no summary for a call that is still running", () => {
    const model = card({ status: "running", endedAt: undefined, preview: FIVE_FIELDS });
    expect(model.summary).toEqual([]);
    expect(model.hiddenLines).toBe(0);
  });
});

describe("layoutTranscript provider result cards", () => {
  test("AC-9 draws a pretty-printed result as fields, then counts the withheld ones", () => {
    const preview = JSON.stringify(
      { feature: "f1", phase: "review", stories: [{ id: "US-001", status: "passed" }] },
      null,
      2,
    );
    const rows = layoutOf(toolEntry({ name: "nax-workflow__state", preview }), 80);
    expect(rows).toEqual([
      `${theme.glyphs.bullet} nax workflow · state`,
      "  ⎿  feature: f1",
      "     phase: review",
      "     stories:",
      "     … +2 lines (ctrl+o to expand)",
    ]);
  });

  test("AC-10 clips one wide field onto a single row narrower than the layout", () => {
    const rows = layoutOf(toolEntry({ name: "nax-jobs__list", preview: LONG_LOG }), 40);
    expect(rows).toHaveLength(2);
    const summary = rows[1] ?? "";
    expect(summary.startsWith("  ⎿  log: ")).toBe(true);
    expect(summary.endsWith("…")).toBe(true);
    expect(displayWidth(summary)).toBeLessThanOrEqual(40);
  });

  test("AC-11 wraps the same wide field when expanded, with no hidden count", () => {
    const rows = layoutOf(toolEntry({ name: "nax-jobs__list", preview: LONG_LOG }), 40, true);
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.some((row) => row.includes("… +"))).toBe(false);
    expect(rows.every((row) => displayWidth(row) <= 40)).toBe(true);
    const drawn = rows.slice(1).join("");
    expect(drawn).toContain("log:");
    expect(drawn.replace(/[^x]/g, "")).toHaveLength(120);
  });

  test("AC-12 clips a result the byte cap cut short as raw text, not fields", () => {
    const rows = layoutOf(toolEntry({ preview: CAPPED_MINIFIED }), 40);
    expect(rows).toHaveLength(3);
    const summary = rows[1] ?? "";
    expect(summary.startsWith('  ⎿  {"log":"')).toBe(true);
    expect(summary.endsWith("…")).toBe(true);
    expect(displayWidth(summary)).toBeLessThanOrEqual(40);
    expect(rows[2]?.endsWith("… truncated")).toBe(true);
  });
});

/** A provider result whose one field holds an all-scalar array: the F26 case. */
const ARGV = '{"argv":["nax","bot","review"]}';
/** The same field, short enough to fit the layout whole at width 100. */
const SHORT_ARGV = '{"argv":["a","b"]}';

describe("provider result arrays", () => {
  test("AC-14 expanded, lists an all-scalar array's items one per row", () => {
    const model = card({ name: "nax-jobs__list", preview: ARGV }, true);
    expect(texts(model)).toEqual(["argv:", "  - nax", "  - bot", "  - review"]);
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-15 collapsed, keeps the array inline on its field's own row", () => {
    const model = card({ name: "nax-jobs__list", preview: ARGV });
    expect(texts(model)).toEqual(["argv: [nax, bot, review]"]);
    expect(model.summary[0]?.clip).toBe(true);
  });

  test("AC-16 draws each item under the card's result prefix and indent", () => {
    const rows = layoutOf(toolEntry({ name: "nax-jobs__list", preview: SHORT_ARGV }), 100, true);
    expect(rows).toEqual([`${theme.glyphs.bullet} nax jobs · list`, "  ⎿  argv:", "       - a", "       - b"]);
  });

  test("AC-17 an expanded card withholds nothing, so it draws no expand hint", () => {
    const rows = layoutOf(toolEntry({ name: "nax-jobs__list", preview: SHORT_ARGV }), 100, true);
    expect(rows.some((row) => row.includes("lines (ctrl+o to expand)"))).toBe(false);
  });
});
