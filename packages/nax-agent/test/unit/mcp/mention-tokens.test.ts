/**
 * `findMentionTokens` and `formatMentionToken` on the public `@nathapp/nax-agent/mcp` entry
 * (US-003): the textual `@path` grammar a host scans a typed message with, and the inverse it
 * writes a path back with. Both are entered through the entry, never a `#src/` path, so the tests
 * pin the names an embedder can actually import.
 */
import { describe, expect, test } from "bun:test";
import { findMentionTokens, formatMentionToken } from "@nathapp/nax-agent/mcp";

describe("findMentionTokens", () => {
  test("AC-1 reads a resource-shaped path as one token between words", () => {
    expect(findMentionTokens("see @docs:mem://a now")).toEqual([
      { start: 4, end: 17, path: "docs:mem://a", quoted: false },
    ]);
  });

  test("AC-2 reads a quoted path containing a space", () => {
    expect(findMentionTokens('@"a b.md"')).toEqual([{ start: 0, end: 9, path: "a b.md", quoted: true }]);
  });

  test("AC-3 ignores an @ that is neither at the start nor after whitespace", () => {
    expect(findMentionTokens("mail a@b.c")).toEqual([]);
  });

  test("AC-4 ignores a bare @, an empty quoted path and an unclosed quote", () => {
    expect(findMentionTokens('@ and @"" and @"open')).toEqual([]);
  });
});

describe("formatMentionToken", () => {
  test("AC-5 quotes a path holding whitespace", () => {
    expect(formatMentionToken("a b.md")).toBe('@"a b.md"');
  });

  test("AC-6 leaves a path without whitespace unquoted", () => {
    expect(formatMentionToken("a.md")).toBe("@a.md");
  });
});
