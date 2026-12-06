/**
 * US-001: the pure renderer a provider tool card lays its result out from — a tool's JSON
 * result as `key: value` lines, so the card shows fields instead of `{` or one minified line
 * that wraps mid-token.
 */
import { describe, expect, test } from "bun:test";
import { resultFieldLines } from "@/tui/chat/tool-result-fields";

/** A case that renders to exact lines: the AC it covers, the result text, and the lines. */
interface Rendered {
  readonly ac: string;
  readonly text: string;
  readonly expected: readonly string[];
}

const RENDERED: Rendered[] = [
  { ac: "AC-1", text: '{"state":"succeeded","id":"j-1"}', expected: ["state: succeeded", "id: j-1"] },
  { ac: "AC-2", text: '{"n":3,"ok":true,"gone":null}', expected: ["n: 3", "ok: true", "gone: null"] },
  { ac: "AC-3", text: '{"note":""}', expected: ['note: ""'] },
  { ac: "AC-4", text: '{"meta":{},"tags":[]}', expected: ["meta: {}", "tags: []"] },
  {
    ac: "AC-5",
    text: '{"argv":["nax","bot","fix","#3078"]}',
    expected: ["argv: [nax, bot, fix, #3078]"],
  },
  { ac: "AC-6", text: '{"argv":["a\\nb","c"]}', expected: ["argv: [a b, c]"] },
  {
    ac: "AC-7",
    text: '{"logTail":"line one\\nline two\\n"}',
    expected: ["logTail:", "  line one", "  line two"],
  },
  {
    ac: "AC-8",
    text: '{"job":{"id":"j-1","state":"running"}}',
    expected: ["job:", "  id: j-1", "  state: running"],
  },
  {
    ac: "AC-9",
    text: '{"jobs":[{"id":"j-1","kind":"run"},{"id":"j-2","kind":"plan"}]}',
    expected: ["jobs:", "  - id: j-1", "    kind: run", "  - id: j-2", "    kind: plan"],
  },
  {
    ac: "AC-10",
    text: '[{"id":"j-1"},"x",[1,2],{}]',
    expected: ["- id: j-1", "- x", "- [1, 2]", "- {}"],
  },
  {
    ac: "AC-12",
    text: '{"chain":"c1","state":"active"}\nCall step 1 now.',
    expected: ["chain: c1", "state: active", "Call step 1 now."],
  },
  { ac: "AC-15", text: "{}", expected: ["{}"] },
  { ac: "AC-15", text: "[]", expected: ["[]"] },
  { ac: "AC-16", text: '{"out":"done\\n"}', expected: ["out: done"] },
  { ac: "AC-17", text: '{"log":"a\\n\\nb"}', expected: ["log:", "  a", "", "  b"] },
  {
    ac: "AC-18",
    text: '{"log":"a\\r\\nb","argv":["x\\r\\ny"]}',
    expected: ["log:", "  a", "  b", "argv: [x y]"],
  },
  { ac: "AC-19", text: '{"a":1}\r\nx\r\n\r\ny\n', expected: ["a: 1", "x", "", "y"] },
  { ac: "AC-20", text: '{"argv":["x\\n","y"]}', expected: ["argv: [x, y]"] },
];

/** A case the expanded view renders to exact lines: the AC it covers, the text, and the lines. */
interface ExpandedRendered {
  readonly ac: string;
  readonly text: string;
  readonly expected: readonly string[];
}

const EXPANDED: ExpandedRendered[] = [
  {
    ac: "AC-3",
    text: '{"argv":["nax","bot","review"]}',
    expected: ["argv:", "  - nax", "  - bot", "  - review"],
  },
  { ac: "AC-4", text: '{"job":{"argv":["a","b"]}}', expected: ["job:", "  argv:", "    - a", "    - b"] },
  { ac: "AC-5", text: '{"ids":[1,true,null]}', expected: ["ids:", "  - 1", "  - true", "  - null"] },
  { ac: "AC-6", text: '{"tags":[]}', expected: ["tags: []"] },
  { ac: "AC-7", text: '{"rows":[[1,2],"x"]}', expected: ["rows:", "  - [1, 2]", "  - x"] },
  { ac: "AC-8", text: '{"log":["a\\nb","c"]}', expected: ["log:", "  - a", "    b", "  - c"] },
  { ac: "AC-10", text: '{"jobs":[{"argv":["a"]}]}', expected: ["jobs:", "  - argv:", "      - a"] },
];

describe("resultFieldLines", () => {
  test.each(RENDERED)("US-001 $ac renders the tool result as its field lines", ({ text, expected }) => {
    expect(resultFieldLines(text)).toEqual(expected);
  });

  test("US-001 AC-11 reads a pretty-printed result as the lines its minified form reads", () => {
    const value = { phase: "review", stories: [{ id: "US-001", status: "passed" }] };
    const expected = ["phase: review", "stories:", "  - id: US-001", "    status: passed"];
    expect(resultFieldLines(JSON.stringify(value, null, 2))).toEqual(expected);
    expect(resultFieldLines(JSON.stringify(value))).toEqual(expected);
  });

  test.each([
    { label: "text that is not JSON", text: "exit 0" },
    { label: "a JSON string scalar", text: '"ok"' },
    { label: "a JSON number scalar", text: "42" },
    { label: "a JSON boolean scalar", text: "true" },
    { label: "a JSON null", text: "null" },
    { label: "JSON the preview cap cut short", text: '{"jobs":[{"id":"j-1"' },
  ])("US-001 AC-13 returns undefined for $label", ({ text }) => {
    expect(resultFieldLines(text)).toBeUndefined();
  });

  test("US-001 AC-14 returns undefined for an empty and for a whitespace-only result", () => {
    expect(resultFieldLines("")).toBeUndefined();
    expect(resultFieldLines(" \n\t ")).toBeUndefined();
  });

  test("reads the spec's worked example as fields, a block of jobs and an indented log tail", () => {
    const text = JSON.stringify({
      jobs: [{ id: "j-123", argv: ["nax", "bot", "fix", "#3078"], state: "succeeded" }],
      logTail: "line one\nline two\n",
      meta: {},
      note: "",
    });
    expect(resultFieldLines(text)).toEqual([
      "jobs:",
      "  - id: j-123",
      "    argv: [nax, bot, fix, #3078]",
      "    state: succeeded",
      "logTail:",
      "  line one",
      "  line two",
      "meta: {}",
      'note: ""',
    ]);
  });

  test("keeps an array item's inner blank line empty, so no line ends in a space", () => {
    expect(resultFieldLines('["a\\n\\nb"]')).toEqual(["- a", "", "  b"]);
  });

  test("renders a top-level array in block form even when every item is a scalar", () => {
    expect(resultFieldLines("[1,2]")).toEqual(["- 1", "- 2"]);
  });

  test("US-001 AC-19 keeps the blank lines after the JSON line, dropping only its last break", () => {
    expect(resultFieldLines('{"a":1}\nx\r\n\r\n')).toEqual(["a: 1", "x", ""]);
    expect(resultFieldLines('{"a":1}\nx\n\n\n')).toEqual(["a: 1", "x", "", ""]);
  });

  test("US-001 AC-19 reads a result that is only JSON from its trimmed text, so blanks above it go", () => {
    expect(resultFieldLines('{"a":1}\n\n\n')).toEqual(["a: 1"]);
  });
});

describe("resultFieldLines expanded", () => {
  test("US-001 AC-1 lists an all-scalar array inline when the card passes no option", () => {
    expect(resultFieldLines('{"argv":["nax","bot","review"]}')).toEqual(["argv: [nax, bot, review]"]);
  });

  test("US-001 AC-2 lists it inline when the card is collapsed", () => {
    expect(resultFieldLines('{"argv":["nax","bot","review"]}', { expanded: false })).toEqual([
      "argv: [nax, bot, review]",
    ]);
  });

  test.each(EXPANDED)("US-001 $ac lists the array's items one per row", ({ text, expected }) => {
    expect(resultFieldLines(text, { expanded: true })).toEqual(expected);
  });

  test("US-001 AC-9 returns undefined for text that is not JSON, even when expanded", () => {
    expect(resultFieldLines("not json", { expanded: true })).toBeUndefined();
  });

  test("US-001 AC-18 returns undefined for text that is not JSON, as today", () => {
    expect(resultFieldLines("not json")).toBeUndefined();
    expect(resultFieldLines("not json", { expanded: false })).toBeUndefined();
  });
});
