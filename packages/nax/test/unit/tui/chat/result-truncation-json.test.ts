/**
 * A truncated provider result that still reads as fields (chat-transcript-readability US-003).
 *
 * nax-agent caps a tool result at `TOOL_RESULT_PREVIEW_BYTES` (4096) before the model sees it,
 * so a large `nax workflow · state` result is cut mid-JSON with no marker line at all. The
 * preview cannot be parsed, `resultFieldLines` gives up, and the card degraded to `{`, `"features": [`, `{`.
 *
 * `closeTruncatedJson` recovers the fields the preview still holds — conservatively: a cut
 * element, a number included, is dropped whole rather than guessed at — and the card counts a
 * preview that filled the cap as truncated, so the result ends with the `… truncated` row.
 *
 * `tool-card-provider.test.ts` is close to its size limit, so these cases live here.
 */
import { describe, expect, test } from "bun:test";
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";
import { closeTruncatedJson } from "@/tui/chat/result-truncation";
import { toolCardModel } from "@/tui/chat/tool-card";
import { resultFieldLines } from "@/tui/chat/tool-result-fields";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";
/** The provider a jobs card is titled from: `nax jobs · list`. */
const JOBS = "nax-jobs__list";
/** The provider a workflow-state card is titled from: `nax workflow · state`. */
const STATE = "nax-workflow__state";
/** The row a result with no marker says it was cut short with. */
const BARE_ROW = "… truncated";
/** The row the counted marker of AC-7 becomes. */
const COUNTED_ROW = "… truncated · showing 2178 of 2879 bytes";
/** The bare marker shape, as nax-agent writes it: no spill path, no counts. */
const BARE_MARKER = "... [truncated]";
/** The counted marker shape, as nax-agent writes it. */
const COUNTED_MARKER = "... [truncated: showing 2178 of 2879 bytes]";

/** The jobs result a 4096-byte cap cut mid-way, with the marker nax-agent wrote for the model. */
const JOBS_HEAD = '{"jobs":[{"id":"plan-1","state":"succeeded"},{"id":"run-2","st';
const JOBS_PREVIEW = `${JOBS_HEAD}\n${COUNTED_MARKER}`;

/** Sixty features, pretty-printed: the shape and size of a `nax workflow · state` result. */
const STATE_JSON = JSON.stringify(
  {
    features: Array.from({ length: 60 }, (_unused, index) => ({
      name: `feature-${index}`,
      spec: `.nax/features/feature-${index}/spec.md`,
      stage: "not-started",
    })),
  },
  null,
  2,
);
/** That result as the byte cap leaves it: cut mid-value, with no marker line at all. */
const CAPPED_STATE = capped(STATE_JSON);

/** A minified result the byte cap cut, the way a long single-line log arrives. */
const CAPPED_LOG = capped(JSON.stringify({ log: "x".repeat(5000) }));

/** `l` lines filling the cap exactly: a plain-text Bash result too large for the model. */
const CAPPED_BASH = "l\n".repeat(TOOL_RESULT_PREVIEW_BYTES / 2);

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

/** The value a text closes to, failing the test when the text does not repair at all. */
function closedValue(text: string): unknown {
  const closed = closeTruncatedJson(text);
  if (closed === undefined) throw new Error(`expected ${JSON.stringify(text)} to repair`);
  return closed.value;
}

/** A preview cut at the cap, the way nax-agent cuts one for the model; the fixtures are ASCII. */
function capped(text: string): string {
  return text.slice(0, TOOL_RESULT_PREVIEW_BYTES);
}

describe("closeTruncatedJson", () => {
  test("AC-1 drops the field whose value was cut mid-string", () => {
    expect(closeTruncatedJson('{"a":1,"b":{"c":2,"d":"xy')).toEqual({ value: { a: 1, b: { c: 2 } } });
  });

  test("AC-2 drops the cut final number of an array whole", () => {
    expect(closeTruncatedJson("[1,2,3")).toEqual({ value: [1, 2] });
  });

  test("AC-3 reads a comma inside a string with an escaped quote as text, not a cut point", () => {
    expect(closeTruncatedJson('{"a":"x\\",y')).toEqual({ value: {} });
  });

  test("AC-4 drops the field whose key was cut mid-string", () => {
    expect(closeTruncatedJson('{"a":[1,2],"b')).toEqual({ value: { a: [1, 2] } });
  });

  test("AC-5 returns the value of text that parses whole", () => {
    expect(closeTruncatedJson('{"a":1}')).toEqual({ value: { a: 1 } });
  });

  test("AC-6 returns nothing for text that is not JSON at all", () => {
    expect(closeTruncatedJson("exit 0")).toBeUndefined();
  });

  test("returns nothing for a blank text", () => {
    expect(closeTruncatedJson("  \n ")).toBeUndefined();
  });

  test("returns the value of a JSON scalar that parses whole", () => {
    expect(closeTruncatedJson('"ok"')).toEqual({ value: "ok" });
    expect(closeTruncatedJson("null")).toEqual({ value: null });
  });

  test("closes a text cut right after a value, cutting at the comma that followed it", () => {
    expect(closeTruncatedJson('{"a":1,"b":')).toEqual({ value: { a: 1 } });
  });

  test("recovers the first complete text when a second one follows it", () => {
    expect(closeTruncatedJson('{"a":1}{"b"')).toEqual({ value: { a: 1 } });
  });

  test("closes nothing but the brackets it opened when the first value is cut", () => {
    expect(closeTruncatedJson('{"jobs":[{"id":"plan-1","sta')).toEqual({ value: { jobs: [{ id: "plan-1" }] } });
  });
});

describe("provider cards of a repaired result", () => {
  test("AC-7 shows a result the marker cut short as fields, then the counted row", () => {
    expect(resultFieldLines(JOBS_HEAD)).toBeUndefined();
    const model = card({ name: JOBS, preview: JOBS_PREVIEW });
    expect(texts(model)).toEqual(["jobs:", "  - id: plan-1", "    state: succeeded", COUNTED_ROW]);
  });

  test("AC-8 counts the one field line the collapse withholds, never the truncation row", () => {
    const model = card({ name: JOBS, preview: JOBS_PREVIEW });
    expect(model.hiddenLines).toBe(1);
    expect(model.summary.at(-1)).toEqual({ text: COUNTED_ROW, tone: "muted" });
  });
});

describe("provider cards of a result the byte cap cut short", () => {
  test("AC-9 reads the capped pretty-printed state as fields", () => {
    expect(Buffer.byteLength(CAPPED_STATE, "utf8")).toBe(TOOL_RESULT_PREVIEW_BYTES);
    expect(resultFieldLines(CAPPED_STATE)).toBeUndefined();
    const model = card({ name: STATE, preview: CAPPED_STATE });
    expect(model.summary[0]?.text).toBe("features:");
  });

  test("AC-10 ends the capped state with one muted truncation row", () => {
    const model = card({ name: STATE, preview: CAPPED_STATE });
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });

  test("AC-11 expanded, draws every field of the repaired value, then the truncation row", () => {
    const repaired = closedValue(CAPPED_STATE);
    const expected = resultFieldLines(JSON.stringify(repaired));
    if (expected === undefined) throw new Error("the repaired state has no fields");
    const model = card({ name: STATE, preview: CAPPED_STATE }, true);
    expect(texts(model)).toEqual([...expected, BARE_ROW]);
    expect(texts(model)[0]).toBe("features:");
    expect(model.hiddenLines).toBe(0);
  });

  test("AC-12 keeps a minified result the cap cut as its raw clipped line", () => {
    expect(resultFieldLines(CAPPED_LOG)).toBeUndefined();
    expect(closedValue(CAPPED_LOG)).toEqual({});
    const model = card({ name: JOBS, preview: CAPPED_LOG });
    expect(model.summary[0]?.text.startsWith('{"log":"')).toBe(true);
    expect(model.summary[0]?.clip).toBe(true);
  });

  test("AC-13 labels that capped minified result truncated", () => {
    const model = card({ name: JOBS, preview: CAPPED_LOG });
    expect(model.summary.at(-1)?.text).toBe(BARE_ROW);
  });

  test("AC-15 labels an ok Bash result that filled the cap truncated", () => {
    expect(Buffer.byteLength(CAPPED_BASH, "utf8")).toBe(TOOL_RESULT_PREVIEW_BYTES);
    const model = card({ name: "Bash", input: { command: "ls" }, preview: CAPPED_BASH });
    expect(model.summary.at(-1)).toEqual({ text: BARE_ROW, tone: "muted" });
  });
});

describe("provider cards that repair to nothing", () => {
  test("AC-14 reads a marker-truncated array as the fields of its complete items", () => {
    expect(resultFieldLines("[1]")).toEqual(["- 1"]);
    const model = card({ name: JOBS, preview: `[1,\n${BARE_MARKER}` });
    expect(texts(model)).toEqual(["- 1", BARE_ROW]);
  });

  test("AC-16 keeps the body's own lines when no cut point repairs it as JSON", () => {
    expect(closeTruncatedJson("not-json")).toBeUndefined();
    const model = card({ name: JOBS, preview: `not-json\n${BARE_MARKER}` });
    expect(texts(model)).toEqual(["not-json", BARE_ROW]);
  });

  test.each([['{"log":"cut'], ['["cut']])("AC-17 keeps the body %s when repair holds nothing to show", (body) => {
    expect(closedValue(`${body}\n`)).toEqual(body.startsWith("{") ? {} : []);
    const model = card({ name: JOBS, preview: `${body}\n${BARE_MARKER}` });
    expect(texts(model)).toEqual([body, BARE_ROW]);
  });

  test("does not repair a body that is not truncated at all", () => {
    const model = card({ name: JOBS, preview: '{"a":1,"b"' });
    expect(texts(model)).toEqual(['{"a":1,"b"']);
  });
});
