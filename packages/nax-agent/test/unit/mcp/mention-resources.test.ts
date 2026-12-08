/**
 * `resourceMentionOf` and `resourceRecord` — plus the exported limits — on the public
 * `@nathapp/nax-agent/mcp` entry (US-003): how a host decides a token names one MCP resource,
 * and what each read answer becomes in the envelope. Everything is entered through the entry,
 * never a `#src/` path, so the tests pin the names an embedder can actually import.
 */
import { describe, expect, test } from "bun:test";
import {
  MENTION_FILE_MAX_CHARS,
  MENTION_REFUSAL_PREFIX,
  MENTION_TOTAL_MAX_CHARS,
  type MentionToken,
  resourceMentionOf,
  resourceRecord,
} from "@nathapp/nax-agent/mcp";

/** The attached server ids a host offers. */
const IDS: readonly string[] = ["docs"];

function token(path: string, quoted = false): MentionToken {
  return { start: 0, end: path.length + 1, path, quoted };
}

describe("resourceMentionOf", () => {
  test("AC-12 strips sentence punctuation from an unquoted uri and keeps the typed form verbatim", () => {
    expect(resourceMentionOf(token("docs:mem://a."), IDS)).toEqual({
      serverId: "docs",
      uri: "mem://a",
      verbatim: "mem://a.",
    });
  });

  test("AC-13 keeps a quoted uri exactly as typed", () => {
    expect(resourceMentionOf(token("docs:mem://a.", true), IDS)).toEqual({
      serverId: "docs",
      uri: "mem://a.",
      verbatim: "mem://a.",
    });
  });

  test("AC-14 returns undefined when the server was not attached", () => {
    expect(resourceMentionOf(token("other:mem://a"), IDS)).toBeUndefined();
  });

  test("AC-15 returns undefined when the uri is empty", () => {
    expect(resourceMentionOf(token("docs:"), IDS)).toBeUndefined();
  });
});

describe("resourceRecord", () => {
  test("AC-16 attaches the whole body and counts its lines", () => {
    expect(resourceRecord("docs:a", { isError: false, content: "l1\nl2\n", bytesPreTruncation: 6 })).toEqual({
      path: "docs:a",
      status: "attached",
      note: "2 lines",
      body: "l1\nl2\n",
    });
  });

  test("AC-17 marks a body the server sliced as cut, naming both byte counts", () => {
    expect(resourceRecord("docs:a", { isError: false, content: "abc", bytesPreTruncation: 10 })).toEqual({
      path: "docs:a",
      status: "cut",
      note: "first 3 of 10 bytes",
      body: "abc",
    });
  });

  test("AC-18 refuses with the server's first line and an empty body", () => {
    expect(resourceRecord("docs:a", { isError: true, content: "boom\nmore", bytesPreTruncation: 9 })).toEqual({
      path: "docs:a",
      status: "refused",
      note: "not attached: boom",
      body: "",
    });
  });

  test("AC-19 refuses with the shared no-reason wording when the server gave no text", () => {
    expect(resourceRecord("docs:a", { isError: true, content: "", bytesPreTruncation: 0 })).toEqual({
      path: "docs:a",
      status: "refused",
      note: "not attached: no reason given",
      body: "",
    });
  });
});

describe("the exported mention limits", () => {
  test("AC-20 MENTION_TOTAL_MAX_CHARS is the per-message budget", () => {
    expect(MENTION_TOTAL_MAX_CHARS).toBe(400_000);
  });

  test("AC-21 MENTION_FILE_MAX_CHARS is the per-mention budget", () => {
    expect(MENTION_FILE_MAX_CHARS).toBe(100_000);
  });

  test("AC-22 MENTION_REFUSAL_PREFIX is the prefix every refusal note opens with", () => {
    expect(MENTION_REFUSAL_PREFIX).toBe("not attached: ");
  });
});
