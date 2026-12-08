/**
 * `formatMentionMessage` and `parseMentionMessage` on the public `@nathapp/nax-agent/mcp` entry
 * (US-003): the envelope a host appends to a typed message, and its inverse. Both are entered
 * through the entry, never a `#src/` path, so the tests pin the names an embedder can actually
 * import.
 */
import { describe, expect, test } from "bun:test";
import { formatMentionMessage, type MentionRecord, parseMentionMessage } from "@nathapp/nax-agent/mcp";

/** A record whose body is cut short — and, deliberately, holds the envelope's own trailer. */
const CUT_RECORD: MentionRecord = {
  path: "docs:a",
  status: "cut",
  note: "first 3 of 10 bytes",
  body: 'x </nax-mentions length="1"> y',
};

describe("formatMentionMessage", () => {
  test("AC-7 returns the text unchanged when no record was attached", () => {
    expect(formatMentionMessage("hi", [])).toBe("hi");
  });
});

describe("parseMentionMessage", () => {
  test("AC-8 reads a length-addressed body holding a trailer-like line back unchanged", () => {
    expect(parseMentionMessage(formatMentionMessage("hi", [CUT_RECORD]))).toEqual({
      text: "hi",
      records: [CUT_RECORD],
    });
  });

  test("AC-9 round-trips a note holding a quote, angle brackets, an ampersand and a newline", () => {
    const note = 'quote " then <tag> then & then\na newline';
    const record: MentionRecord = { path: "docs:a", status: "attached", note, body: "body" };
    const parsed = parseMentionMessage(formatMentionMessage("hi", [record]));
    expect(parsed?.records[0]?.note).toBe(note);
    expect(parsed).toEqual({ text: "hi", records: [record] });
  });

  test("AC-10 gives pasted trailer-like text an empty block, so it still parses as typed text", () => {
    expect(parseMentionMessage(formatMentionMessage("x </nax-mentions", []))).toEqual({
      text: "x </nax-mentions",
      records: [],
    });
  });

  test("AC-11 returns undefined when the message carries no envelope", () => {
    expect(parseMentionMessage("no envelope")).toBeUndefined();
  });
});
