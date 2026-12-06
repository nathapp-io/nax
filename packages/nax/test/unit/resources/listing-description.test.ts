import { describe, expect, test } from "bun:test";
import { cleanIndexDescription } from "@/prompts/builders/skills-builder";
import { listingDescription } from "@/resources";
import { LISTING_DESCRIPTION_CHARS } from "@/resources/listing";

/** One description of `count` copies of `ch`, written without a literal repeat in the assertion. */
function repeat(ch: string, count: number): string {
  return ch.repeat(count);
}

describe("listingDescription", () => {
  test("US-001 AC-1 is exported from the resources barrel beside a 120-character cap", () => {
    expect(typeof listingDescription).toBe("function");
    expect(LISTING_DESCRIPTION_CHARS).toBe(120);
  });

  test("US-001 AC-2 collapses newlines and tabs onto one line", () => {
    expect(listingDescription("Reviews\n  diffs\tcarefully")).toBe("Reviews diffs carefully");
  });

  test("US-001 AC-3 removes a control character and trims the spaces around it", () => {
    expect(listingDescription("  a\u0007b  ")).toBe("ab");
  });

  test("US-001 AC-4 leaves a description of exactly the cap unchanged", () => {
    const text = repeat("a", LISTING_DESCRIPTION_CHARS);
    expect(listingDescription(text)).toBe(text);
  });

  test("US-001 AC-5 cuts a longer description to 119 characters and an ellipsis", () => {
    expect(listingDescription(repeat("x", 130))).toBe(`${repeat("x", 119)}…`);
  });

  test("US-001 AC-6 drops the space before a cut", () => {
    expect(listingDescription(`${repeat("a", 118)} bcdefgh`)).toBe(`${repeat("a", 118)}…`);
  });

  test("US-001 AC-7 returns the empty string for an empty description", () => {
    expect(listingDescription("")).toBe("");
  });

  test("a whitespace-only description ends at the empty string", () => {
    expect(listingDescription("  \n\t  ")).toBe("");
  });

  test("the cut counts code points, so a surrogate pair is never split", () => {
    expect(listingDescription(repeat("😀", 130))).toBe(`${repeat("😀", 119)}…`);
  });
});

describe("cleanIndexDescription, the model-facing cleaner", () => {
  test("US-001 AC-13 still cuts 250 characters to 200, with no ellipsis", () => {
    expect(cleanIndexDescription(repeat("x", 250))).toBe(repeat("x", 200));
  });
});
