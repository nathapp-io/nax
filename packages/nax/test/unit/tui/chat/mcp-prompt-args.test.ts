/**
 * US-006 — the positional argument tokenizer behind `/server:prompt`, and the usage line a
 * missing required argument shows. Arguments are typed, never picked: a double-quoted token
 * keeps its spaces, the last declared argument takes the rest of the line, and the quotes the
 * overflow swallowed stay in the text because the server sees the line as the person typed it.
 */
import { describe, expect, test } from "bun:test";
import type { McpPromptArgument } from "@nathapp/nax-agent/mcp";
import { parsePromptArgs, promptUsage } from "@/tui/chat/mcp-prompt-args";

/** The default fixture: a required file and an optional focus. */
const DECLARED: readonly McpPromptArgument[] = [
  { name: "file", required: true },
  { name: "focus", required: false },
];
/** A lone required argument, so overflow lands on the first token. */
const FILE_ONLY: readonly McpPromptArgument[] = [{ name: "file", required: true }];

describe("parsePromptArgs", () => {
  test("takes a quoted token's spaces and the next token as the second argument", () => {
    expect(parsePromptArgs('a.ts "be strict"', DECLARED)).toEqual({
      ok: true,
      args: { file: "a.ts", focus: "be strict" },
    });
  });

  test("gives the last declared argument the rest of the line when there are more tokens than arguments", () => {
    const parsed = parsePromptArgs("a.ts be very strict", DECLARED);
    expect(parsed).toEqual({ ok: true, args: { file: "a.ts", focus: "be very strict" } });
  });

  test("omits an argument that got no token", () => {
    expect(parsePromptArgs("a.ts", DECLARED)).toEqual({ ok: true, args: { file: "a.ts" } });
  });

  test("refuses a blank line whose required argument has no token", () => {
    expect(parsePromptArgs("", FILE_ONLY)).toEqual({ ok: false });
  });

  test("refuses text when the prompt declares no argument", () => {
    expect(parsePromptArgs("x", [])).toEqual({ ok: false });
  });

  test("runs an unclosed quote to the end of the line", () => {
    expect(parsePromptArgs('"a b', FILE_ONLY)).toEqual({ ok: true, args: { file: "a b" } });
  });

  test("keeps an empty quoted token as a given value", () => {
    expect(parsePromptArgs('""', FILE_ONLY)).toEqual({ ok: true, args: { file: "" } });
  });

  test("starts the next token right after a closing quote", () => {
    expect(parsePromptArgs('"a"b', DECLARED)).toEqual({ ok: true, args: { file: "a", focus: "b" } });
  });

  test("keeps the quotes the overflowing last argument swallows, as typed", () => {
    expect(parsePromptArgs('"a b" c', FILE_ONLY)).toEqual({ ok: true, args: { file: '"a b" c' } });
  });

  test.each([
    ["a tab", "a\tb"],
    ["a newline", "a\nb"],
  ])("splits tokens on %s", (_label, rest) => {
    expect(parsePromptArgs(rest, DECLARED)).toEqual({ ok: true, args: { file: "a", focus: "b" } });
  });

  test("reads a quote inside an unquoted token literally", () => {
    expect(parsePromptArgs('a"b c', FILE_ONLY)).toEqual({ ok: true, args: { file: 'a"b c' } });
  });

  test("accepts a blank line when the prompt declares no argument", () => {
    expect(parsePromptArgs("  \n\t ", [])).toEqual({ ok: true, args: {} });
  });

  // `__proto__` is a settable accessor on Object.prototype: an argument the server declared with
  // that name must still become an own key, or the required check reads it as missing. The
  // expected record is built with Object.fromEntries, which defines an own property — an object
  // literal spelling `"__proto__"` would set a prototype instead.
  test("keeps an argument named __proto__ as an own key", () => {
    const args = Object.fromEntries([["__proto__", "x"]]);
    expect(parsePromptArgs("x", [{ name: "__proto__", required: true }])).toEqual({ ok: true, args });
  });

  test("keeps an argument named __proto__ when it is the optional one", () => {
    const args = Object.fromEntries([
      ["file", "a.ts"],
      ["__proto__", "y"],
    ]);
    expect(
      parsePromptArgs("a.ts y", [
        { name: "file", required: true },
        { name: "__proto__", required: false },
      ]),
    ).toEqual({
      ok: true,
      args,
    });
  });

  test("trims the overflow text it captures", () => {
    expect(parsePromptArgs("  a.ts   be  strict  ", DECLARED)).toEqual({
      ok: true,
      args: { file: "a.ts", focus: "be  strict" },
    });
  });

  test("refuses a missing required argument even when an optional one was given", () => {
    expect(
      parsePromptArgs("only-one", [
        { name: "a", required: false },
        { name: "b", required: true },
      ]),
    ).toEqual({
      ok: false,
    });
  });

  /**
   * Requiredness is a position, not a name: the earlier token fills the optional argument, so the
   * required one after it has none. Read by name, the optional argument's own value would satisfy
   * the check.
   */
  test("refuses a required argument that follows an optional one sharing its name", () => {
    expect(
      parsePromptArgs("only-one", [
        { name: "file", required: false },
        { name: "file", required: true },
      ]),
    ).toEqual({ ok: false });
  });

  // Two arguments of one name cannot both reach the server: the record has one key, so the later
  // token would silently replace the earlier one and the server would see a different request.
  test("refuses a declaration that repeats an argument name", () => {
    expect(
      parsePromptArgs("a.ts be strict", [
        { name: "file", required: false },
        { name: "file", required: false },
      ]),
    ).toEqual({ ok: false });
  });

  test("refuses a repeated optional name even when both tokens are given", () => {
    expect(
      parsePromptArgs("one two", [
        { name: "focus", required: false },
        { name: "focus", required: false },
      ]),
    ).toEqual({ ok: false });
  });
});

describe("promptUsage", () => {
  test("names the server, the prompt and each argument, required in angle brackets", () => {
    expect(promptUsage("docs", "review", DECLARED)).toBe("usage: /docs:review <file> [focus]");
  });

  test("names no argument when the prompt declares none", () => {
    expect(promptUsage("docs", "hello", [])).toBe("usage: /docs:hello");
  });
});
