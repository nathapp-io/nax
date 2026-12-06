/**
 * US-001: the provider result line logic, moved out of `tool-card.ts` into a leaf module of
 * its own — the fields when the body is JSON, otherwise the fields of the JSON a body
 * nax-agent cut short still closes to, and only then the body's own lines.
 *
 * The card model consumes it through `providerSummary`; these cases pin the moved function's
 * own contract, including the expansion it passes on to `resultFieldLines`.
 */
import { describe, expect, test } from "bun:test";
import { providerResultLines } from "@/tui/chat/provider-result-lines";

/** A collapsed result whose text is whole: no repair is ever attempted. */
const WHOLE = { truncated: false, expanded: false } as const;

describe("providerResultLines", () => {
  test("US-001 AC-11 reads a JSON body as its field lines", () => {
    expect(providerResultLines('{"a":"1"}', WHOLE)).toEqual(["a: 1"]);
  });

  test("US-001 AC-12 reads the fields a body cut short still closes to", () => {
    expect(providerResultLines('{"a":"1","b":"tw', { truncated: true, expanded: false })).toEqual(["a: 1"]);
  });

  test("US-001 AC-13 keeps the body's own lines when the result was not cut short", () => {
    expect(providerResultLines('{"a":"1","b":"tw', { truncated: false, expanded: false })).toEqual([
      '{"a":"1","b":"tw',
    ]);
  });

  test("reads a cut array as the fields of its complete items", () => {
    expect(providerResultLines("[1,", { truncated: true, expanded: false })).toEqual(["- 1"]);
  });

  test("falls back to the body's own lines when the repair holds nothing to show", () => {
    expect(providerResultLines('{"a":', { truncated: true, expanded: false })).toEqual(['{"a":']);
    expect(providerResultLines('"ok"', { truncated: true, expanded: false })).toEqual(['"ok"']);
  });

  test("keeps a multi-line body's lines, without its trailing blank ones", () => {
    expect(providerResultLines("one\ntwo\n", WHOLE)).toEqual(["one", "two"]);
    expect(providerResultLines("", WHOLE)).toEqual([]);
  });

  test("passes the card's expansion on, so an all-scalar array reads one item per row", () => {
    expect(providerResultLines('{"argv":["a","b"]}', { truncated: false, expanded: true })).toEqual([
      "argv:",
      "  - a",
      "  - b",
    ]);
    expect(providerResultLines('{"argv":["a","b"]}', WHOLE)).toEqual(["argv: [a, b]"]);
  });

  test("passes the expansion on to a repaired body's fields too", () => {
    expect(providerResultLines('{"argv":["a","b"],"b":"tw', { truncated: true, expanded: true })).toEqual([
      "argv:",
      "  - a",
      "  - b",
    ]);
  });
});
