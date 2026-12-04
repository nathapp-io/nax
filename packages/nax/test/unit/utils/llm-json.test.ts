/**
 * Unit tests for src/utils/llm-json.ts
 *
 * Tests cover:
 * - extractJsonFromMarkdown: fence stripping with/without preamble
 * - stripTrailingCommas: trailing comma removal
 * - extractJsonObject: bare JSON extraction from narration
 */

import { describe, expect, test } from "bun:test";
import {
  escapeRawControlChars,
  extractJsonFromMarkdown,
  extractJsonObject,
  parseLLMJson,
  stripTrailingCommas,
} from "@/utils/llm-json";

// ---------------------------------------------------------------------------
// extractJsonFromMarkdown
// ---------------------------------------------------------------------------

const JSON_FIXTURE = '{"passed":true,"findings":[]}';

describe("extractJsonFromMarkdown", () => {
  test("returns input unchanged when no fence present", () => {
    expect(extractJsonFromMarkdown(JSON_FIXTURE)).toBe(JSON_FIXTURE);
  });

  test.each<[string, string]>([
    ["```json", `\`\`\`json\n${JSON_FIXTURE}\n\`\`\``],
    ["```", `\`\`\`\n${JSON_FIXTURE}\n\`\`\``],
  ])("extracts JSON from %s fence", (_fenceType, input) => {
    expect(extractJsonFromMarkdown(input)).toBe(JSON_FIXTURE);
  });

  test("handles preamble text before fence (failure mode 2)", () => {
    const input = `I'll verify each AC by reading the implementation files.\n\`\`\`json\n${JSON_FIXTURE}\n\`\`\``;
    expect(extractJsonFromMarkdown(input)).toBe(JSON_FIXTURE);
  });

  test("handles trailing text after closing fence", () => {
    const input = `\`\`\`json\n${JSON_FIXTURE}\n\`\`\`\nAll ACs are met.`;
    expect(extractJsonFromMarkdown(input)).toBe(JSON_FIXTURE);
  });

  test("handles both preamble and trailing text", () => {
    const json = '{"passed":false,"findings":[]}';
    const input = `Let me check.\n\`\`\`json\n${json}\n\`\`\`\nThat's my analysis.`;
    expect(extractJsonFromMarkdown(input)).toBe(json);
  });

  test("returns input unchanged when fence is unclosed", () => {
    const input = "```json\n{";
    expect(extractJsonFromMarkdown(input)).toBe(input);
  });

  test("handles multiline JSON in fence", () => {
    const json = '{\n  "passed": true,\n  "findings": []\n}';
    const input = `\`\`\`json\n${json}\n\`\`\``;
    expect(extractJsonFromMarkdown(input)).toBe(json);
  });
});

// ---------------------------------------------------------------------------
// stripTrailingCommas
// ---------------------------------------------------------------------------

describe("stripTrailingCommas", () => {
  test.each<[string, string]>([
    ['{"a":1,}', '{"a":1}'],
    ["[1,2,3,]", "[1,2,3]"],
  ])("removes trailing comma: %s → %s", (input, expected) => {
    expect(stripTrailingCommas(input)).toBe(expected);
  });

  test("removes trailing comma with whitespace", () => {
    expect(stripTrailingCommas('{"a":1,  }')).toBe('{"a":1}');
  });

  test("handles nested trailing commas", () => {
    expect(stripTrailingCommas('{"a":[1,2,],"b":3,}')).toBe('{"a":[1,2],"b":3}');
  });

  test("leaves valid JSON unchanged", () => {
    expect(stripTrailingCommas(JSON_FIXTURE)).toBe(JSON_FIXTURE);
  });

  // A trailing comma is JSON *syntax*. The same characters inside a string
  // VALUE are data — an acceptance criterion quoting `{a: 1,}`, a review
  // finding quoting an array literal. Rewriting those silently corrupts the
  // payload, and because the result still parses, nothing ever errors.
  test.each<string>([
    '{"note":"use {a: 1,} not {a: 1}"}',
    '{"arr":"x,] y"}',
    '{"spaced":"trailing ,   } inside"}',
    '{"escaped":"quote \\" then ,] here"}',
  ])("preserves comma sequences inside string values: %s", (input) => {
    expect(stripTrailingCommas(input)).toBe(input);
    expect(JSON.parse(stripTrailingCommas(input))).toEqual(JSON.parse(input));
  });

  test("still strips real trailing commas that sit next to string values", () => {
    expect(stripTrailingCommas('{"a":"x,]",}')).toBe('{"a":"x,]"}');
    expect(stripTrailingCommas('["a,}","b,]",]')).toBe('["a,}","b,]"]');
  });

  test("does not treat an escaped backslash as escaping the closing quote", () => {
    // "path\\" is a complete string; the following `,]` is real syntax.
    expect(stripTrailingCommas('["path\\\\",]')).toBe('["path\\\\"]');
  });
});

// ---------------------------------------------------------------------------
// extractJsonObject
// ---------------------------------------------------------------------------

describe("extractJsonObject", () => {
  test.each([["just plain text, no JSON here"], ["{ no closing brace"], [""]])("returns null for %j", (input) => {
    expect(extractJsonObject(input)).toBeNull();
  });

  test("extracts object from pure JSON string", () => {
    expect(extractJsonObject(JSON_FIXTURE)).toBe(JSON_FIXTURE);
  });

  test("extracts object from narration with preamble", () => {
    const input = `After analysis: ${JSON_FIXTURE} All ACs met.`;
    expect(extractJsonObject(input)).toBe(JSON_FIXTURE);
  });

  test("extracts JSON array from text", () => {
    const json = '[{"id":"1"},{"id":"2"}]';
    const input = `Here are the results: ${json}`;
    expect(extractJsonObject(input)).toBe(json);
  });

  test.each<[string, string, string]>([
    ["object", '{"key":[1,2,3]}', '{"key":[1,2,3]}'],
    ["array", '[{"key":"val"}]', '[{"key":"val"}]'],
  ])("prefers %s when its delimiter appears first", (_label, input, expected) => {
    expect(extractJsonObject(input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// parseLLMJson — regression tests for multi-fence and bracket-in-text bugs
// ---------------------------------------------------------------------------

describe("parseLLMJson", () => {
  type Obj = Record<string, unknown>;

  test("parses clean JSON directly", () => {
    const input = '{"verdict":"test_bug","confidence":1}';
    expect(parseLLMJson<Obj>(input)).toEqual({ verdict: "test_bug", confidence: 1 });
  });

  test("extracts JSON from ```json fence with preamble reasoning", () => {
    const json = '{"verdict":"test_bug","confidence":1}';
    const input = `Some reasoning here.\n\`\`\`json\n${json}\n\`\`\``;
    expect(parseLLMJson<Obj>(input)).toEqual({ verdict: "test_bug", confidence: 1 });
  });

  // Regression: plain ``` fence (e.g. bun test output) appears before ```json fence.
  // Bug: tier 2 used to match the plain fence and extract non-JSON content.
  test("prefers ```json fence over earlier plain ``` fence", () => {
    const json = '{"verdict":"test_bug","confidence":1}';
    const input = [
      "Analysis:\n",
      "```\nbun test v1.3.13\n  5 pass\n  0 fail\nRan 5 tests [7.00ms]\n```\n",
      "The assertion is wrong.\n",
      "```json\n",
      json,
      "\n```",
    ].join("");
    expect(parseLLMJson<Obj>(input)).toEqual({ verdict: "test_bug", confidence: 1 });
  });

  // Regression: bun test output contains "[7.00ms]" before the JSON object.
  // Bug: tier 3 used to pick "[" from "[7.00ms]" as the JSON array start,
  // extracting garbage from there to the last "]" in the findings array.
  test("extracts JSON object when [ appears before { in narration text", () => {
    const json = '{"verdict":"test_bug","findings":[{"id":1}]}';
    const input = `Ran 5 tests [7.00ms]\n\nResult: ${json}`;
    expect(parseLLMJson<Obj>(input)).toEqual({ verdict: "test_bug", findings: [{ id: 1 }] });
  });

  // Combined regression: both problems at once — same shape as the real failing response.
  test("handles plain-fence-before-json-fence AND [time] before JSON object", () => {
    const json = '{"verdict":"test_bug","confidence":1,"findings":[{"fixTarget":"test"}]}';
    const input = [
      "Looking at the failing test.\n",
      "```\nbun test v1.3.13\n 5 pass\n 0 fail\nRan 5 tests [7.00ms]\n```\n",
      "The string '0 failures' never appears in the output.\n",
      "```json\n",
      json,
      "\n```",
    ].join("");
    expect(parseLLMJson<Obj>(input)).toEqual({
      verdict: "test_bug",
      confidence: 1,
      findings: [{ fixTarget: "test" }],
    });
  });

  test("throws SyntaxError when all tiers fail", () => {
    expect(() => parseLLMJson("no JSON here at all")).toThrow(SyntaxError);
  });

  // BUG-46: prose braces before the real JSON payload used to mis-slice a
  // naive first-{/last-} extraction (the slice spanned from the prose's
  // opening brace to the payload's closing brace, producing invalid JSON).
  // A brace-balancing scan that tries each `{` candidate in turn fixes this.
  test("parses the real object when prose braces precede it", () => {
    const input = 'the { payload } was: {"a": 1}';
    expect(parseLLMJson<Obj>(input)).toEqual({ a: 1 });
  });

  // #2264: when the outermost object never closes, every later `{` sits inside
  // it. Returning one of those balanced inner objects hands the caller a
  // fragment it cannot tell apart from a real top-level result.
  test("does not return a nested object when the outer object is truncated", () => {
    const input = '{"version":1,"tests":{"passCount":27},"details":{"a":1},"reasoning":"ok"';
    expect(() => parseLLMJson(input)).toThrow(SyntaxError);
  });

  test("still skips a balanced prose brace to reach a later truncated payload's failure", () => {
    expect(() => parseLLMJson('see { this } then {"a": {"b": 1}')).toThrow(SyntaxError);
  });

  // Counter-examples: an UNMATCHED prose brace is not a truncated payload, so
  // a later independent payload must still be found.
  test.each<[string, Obj | number[]]>([
    ['Use { to start objects (see docs). Result: {"a":1}', { a: 1 }],
    ['Don\'t forget the opening { char. {"a":{"b":1}}', { a: { b: 1 } }],
    ["Note the { char used to open objects. Result: [1,2,3]", [1, 2, 3]],
    ['Use {, then see the docs. Result: {"a":1}', { a: 1 }],
    ['Oops { ] mismatched. Result: {"a":1}', { a: 1 }],
    [
      'The config accepts { "verbose": true, "level": 3 and other fields. Final response: {"status": "done"}',
      { status: "done" },
    ],
    ['Shape is { "a": [1, 2] and more. Final: {"status": "done"}', { status: "done" }],
  ])("finds the payload after an unmatched prose brace: %s", (input, expected) => {
    expect(parseLLMJson<Obj | number[]>(input)).toEqual(expected);
  });

  // A length cap usually cuts mid-string or mid-key, not between values. The
  // payload is still truncated, so no nested object may be returned from it.
  test.each([
    ["mid-string", '{"tests":{"passCount":27},"reasoning":"The implement'],
    ["after a trailing backslash", '{"tests":{"passCount":27},"reasoning":"path C:\\'],
    ["mid-key", '{"tests":{"passCount":27},"reaso'],
    ["after a colon", '{"tests":{"passCount":27},"reasoning":'],
  ])("does not return a nested object when the outer object is cut %s", (_label, input) => {
    expect(() => parseLLMJson(input)).toThrow(SyntaxError);
  });

  test("a truncated nested object's first key still reads as truncation, not prose", () => {
    expect(() => parseLLMJson('{"tests":{"passCount":27},"reasoning":{"summ')).toThrow(SyntaxError);
  });

  // The truncation check runs once per unclosed opener; it must stay linear.
  test("a long run of stray braces is handled in linear time", () => {
    const started = performance.now();
    expect(() => parseLLMJson("{".repeat(16_000))).toThrow(SyntaxError);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("does not return a nested array when the outer object is truncated", () => {
    expect(() => parseLLMJson('{"files":[1,2],"note":"cut"')).toThrow(SyntaxError);
  });

  // Counter-example — a `}` inside a JSON string must still parse correctly
  // (string-state tracking must not be broken by the brace-balancing fix).
  test("counter-example — a closing brace inside a JSON string still parses", () => {
    const input = '{"ok": true, "note": "closing brace } inside string"}';
    expect(parseLLMJson<Obj>(input)).toEqual({ ok: true, note: "closing brace } inside string" });
  });
});

// ---------------------------------------------------------------------------
// #3115: an outer object that closes but does not parse
// ---------------------------------------------------------------------------

describe("parseLLMJson with a balanced but invalid outer container (#3115)", () => {
  type Obj = Record<string, unknown>;

  // Every reply below is one payload with one defect. Each used to come back as one of its own nested
  // fragments, which a caller cannot tell from a real top-level result.
  test.each([
    [
      "one unescaped quote in a string value",
      '{"retire":[{"slug":"a","reason":"shipped"},{"slug":"b","reason":"the "nax run" flow shipped"}],"merge":[]}',
    ],
    ["one missing comma", '{"retire":[{"slug":"a","reason":"r"}{"slug":"b","reason":"r"}],"merge":[]}'],
    ["a review-verdict shape", '{"passed":false,"note":"says "ok"","findings":[{"severity":"low","message":"m"}]}'],
    ["prose before the defective payload", 'Here is the plan: {"retire":[{"slug":"a"}{"slug":"b"}],"merge":[]}'],
  ])("does not return a nested fragment: %s", (_label, input) => {
    expect(() => parseLLMJson(input)).toThrow(SyntaxError);
  });

  // A raw newline in a string: the earlier empty array is nested in the outer object, so the control-character
  // repair runs and the whole reply parses.
  test("repairs a raw newline instead of returning an earlier nested empty array", () => {
    const input = '{"retire":[],"merge":[{"from":["a","b"],"into":{"slug":"c","body":"l1\nl2"}}]}';
    expect(parseLLMJson<Obj>(input)).toEqual({
      retire: [],
      merge: [{ from: ["a", "b"], into: { slug: "c", body: "l1\nl2" } }],
    });
  });

  // Counter-examples: the real payload starts after the failed candidate ends, not inside it.
  test.each<[string, Obj | number[]]>([
    ['the { payload } was: {"a": 1}', { a: 1 }],
    ['see {this} and {that}, then: {"a": {"b": 1}}', { a: { b: 1 } }],
    ["the { payload } was: [1, 2]", [1, 2]],
    [
      'Ran 5 tests [7.00ms]\n\nResult: {"verdict":"ok","findings":[{"id":1}]}',
      { verdict: "ok", findings: [{ id: 1 }] },
    ],
    ['[Result: {"a": 1}]', { a: 1 }],
  ])("still finds a payload after or around prose brackets: %s", (input, expected) => {
    expect(parseLLMJson<Obj | number[]>(input)).toEqual(expected);
  });

  // Many brackets before a bare object (timings, log levels, checkboxes) must not use up the candidate budget.
  test("finds a bare object after more than 50 bracketed log lines", () => {
    const logs = Array.from({ length: 60 }, (_, i) => `[INFO] step ${i} [${i}.00ms]`).join("\n");
    expect(parseLLMJson<Obj>(`${logs}\n{"status":"done"}`)).toEqual({ status: "done" });
  });

  // Accepted trade-off (review of #3117): a payload wrapped in code-like braces is refused rather than guessed at,
  // because the wrapper is indistinguishable from a defective outer object.
  test("refuses a payload nested in a code-like brace wrapper", () => {
    expect(() => parseLLMJson('function f() { return {"a": 1}; }')).toThrow(SyntaxError);
  });
});

// ---------------------------------------------------------------------------
// escapeRawControlChars (#2124)
// ---------------------------------------------------------------------------

describe("escapeRawControlChars", () => {
  test("returns valid JSON unchanged", () => {
    const valid = '{"a":"one","b":[1,2]}';
    expect(escapeRawControlChars(valid)).toBe(valid);
  });

  test("leaves pretty-printing whitespace outside strings alone", () => {
    // The newlines and tabs here are structural JSON whitespace, not string content.
    const pretty = '{\n\t"a": "one"\n}';
    expect(escapeRawControlChars(pretty)).toBe(pretty);
  });

  test("escapes a raw newline inside a string", () => {
    // The \n in this template literal is a REAL newline byte inside the JSON
    // string — exactly what the planner emitted in #2124.
    const raw = '{"analysis":"line one\nline two"}';
    expect(escapeRawControlChars(raw)).toBe('{"analysis":"line one\\nline two"}');
  });

  test("escapes raw tab and carriage return inside a string", () => {
    expect(escapeRawControlChars('{"a":"x\ty"}')).toBe('{"a":"x\\ty"}');
    expect(escapeRawControlChars('{"a":"x\ry"}')).toBe('{"a":"x\\ry"}');
  });

  test("escapes an exotic control char as \\uXXXX", () => {
    expect(escapeRawControlChars('{"a":"x\u0007y"}')).toBe('{"a":"x\\u0007y"}');
  });

  test("does not misread an escaped quote as the end of the string", () => {
    const raw = '{"a":"he said \\"hi\\"\nthen left"}';
    expect(escapeRawControlChars(raw)).toBe('{"a":"he said \\"hi\\"\\nthen left"}');
  });

  test("does not misread a trailing escaped backslash as escaping the closing quote", () => {
    // Value is a single backslash; the newline that follows is structural.
    const raw = '{"a":"c:\\\\",\n"b":"x\ny"}';
    expect(escapeRawControlChars(raw)).toBe('{"a":"c:\\\\",\n"b":"x\\ny"}');
  });

  test("is idempotent", () => {
    const once = escapeRawControlChars('{"a":"x\ny"}');
    expect(escapeRawControlChars(once)).toBe(once);
  });
});

// ---------------------------------------------------------------------------
// parseLLMJson — raw control-character repair tier (#2124)
// ---------------------------------------------------------------------------

describe("parseLLMJson raw control-char repair", () => {
  test("parses an object whose string value holds a raw newline", () => {
    const parsed = parseLLMJson<{ analysis: string; ok: boolean }>('{"analysis":"line one\nline two","ok":true}');
    expect(parsed.analysis).toBe("line one\nline two");
    expect(parsed.ok).toBe(true);
  });

  test("parses through a markdown fence after repair", () => {
    const fenced = '```json\n{"analysis":"a\nb"}\n```';
    expect(parseLLMJson<{ analysis: string }>(fenced).analysis).toBe("a\nb");
  });

  test("still throws when the payload is broken for another reason", () => {
    expect(() => parseLLMJson('{"analysis":"a\nb"')).toThrow(SyntaxError);
  });
});
