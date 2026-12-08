/**
 * `parsePromptArgs` and `promptUsage` on the public `@nathapp/nax-agent/mcp` entry (US-001): the
 * positional grammar a host reads `/server:prompt` arguments with, and the usage line shown when
 * one is missing. Both are entered through the entry, never a `#src/` path, so the tests pin the
 * names an embedder can actually import.
 *
 * `REVIEW` is the fixture the story names: a required `file` and an optional `focus`.
 */
import { describe, expect, test } from "bun:test";
import { type McpPromptArgument, type ParsedPromptArgs, parsePromptArgs, promptUsage } from "@nathapp/nax-agent/mcp";

const REVIEW: readonly McpPromptArgument[] = [
  { name: "file", required: true },
  { name: "focus", required: false },
];

/** The filled arguments of a parse that succeeded; throws so a refusal cannot read as an empty record. */
function argsOf(parsed: ParsedPromptArgs): Record<string, string> {
  if (!parsed.ok) throw new Error("expected the line to parse, got { ok: false }");
  return parsed.args;
}

describe("parsePromptArgs", () => {
  test("AC-1 fills a required argument from the first token and leaves the optional one out", () => {
    expect(parsePromptArgs("a.ts", REVIEW)).toEqual({ ok: true, args: { file: "a.ts" } });
  });

  test("AC-2 gives the last declared argument the rest of the line", () => {
    expect(argsOf(parsePromptArgs("a.ts be very strict", REVIEW)).focus).toBe("be very strict");
  });

  test("AC-3 takes a quoted token's spaces as one argument", () => {
    expect(argsOf(parsePromptArgs('"my file.ts" x', REVIEW)).file).toBe("my file.ts");
  });

  test("AC-4 refuses a blank line whose required argument has no token", () => {
    expect(parsePromptArgs("", REVIEW)).toEqual({ ok: false });
  });

  test("AC-5 keeps a quoted empty token as a given value", () => {
    expect(argsOf(parsePromptArgs('"" x', REVIEW)).file).toBe("");
  });

  test("AC-6 refuses text when the prompt declares no argument", () => {
    expect(parsePromptArgs("extra", [])).toEqual({ ok: false });
  });

  test("AC-7 accepts a blank line when the prompt declares no argument", () => {
    expect(parsePromptArgs("   ", [])).toEqual({ ok: true, args: {} });
  });

  test("AC-8 refuses a declaration that repeats an argument name", () => {
    const declared: readonly McpPromptArgument[] = [
      { name: "x", required: true },
      { name: "x", required: false },
    ];
    expect(parsePromptArgs("a b", declared)).toEqual({ ok: false });
  });

  // The expected record is built with Object.fromEntries, which defines an own property: an object
  // literal spelling `__proto__` would set a prototype instead, so it cannot express the fixture.
  test("AC-9 keeps an argument named __proto__ as an own property", () => {
    const args = argsOf(parsePromptArgs("v", [{ name: "__proto__", required: true }]));
    expect(args).toEqual(Object.fromEntries([["__proto__", "v"]]));
    expect(Object.hasOwn(args, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(args, "__proto__")?.value).toBe("v");
  });

  test("runs an unclosed quote to the end of the line", () => {
    expect(argsOf(parsePromptArgs('"a b', [{ name: "file", required: true }])).file).toBe("a b");
  });
});

describe("promptUsage", () => {
  test("AC-10 names the server, the prompt and each argument, required in angle brackets", () => {
    expect(promptUsage("docs", "review", REVIEW)).toBe("usage: /docs:review <file> [focus]");
  });

  test("names no argument when the prompt declares none", () => {
    expect(promptUsage("docs", "hello", [])).toBe("usage: /docs:hello");
  });
});
