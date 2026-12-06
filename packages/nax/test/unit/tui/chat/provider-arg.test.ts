/**
 * The provider tool argument (chat-transcript-honesty US-003).
 *
 * A provider tool's card argument is its input's first own field, in key order, that reads as
 * one — a non-blank string or a finite number — skipping an absolute path while a field that
 * names something more specific is available. The rule moved out of `tool-card.ts` into its own
 * leaf module so that file stays under its size limit, and this file holds it to its own
 * contract rather than only through a card.
 */
import { describe, expect, test } from "bun:test";
import { providerArg } from "@/tui/chat/provider-arg";

describe("providerArg", () => {
  test("AC-13 skips an absolute path and takes the next field", () => {
    expect(providerArg({ path: "/a", name: "b" })).toBe("b");
  });

  test("takes the first field when it is already an argument", () => {
    expect(providerArg({ feature: "f1", phase: "review" })).toBe("f1");
  });

  test("writes a finite number as its decimal text", () => {
    expect(providerArg({ pr: 3078 })).toBe("3078");
    expect(providerArg({ ratio: Number.POSITIVE_INFINITY })).toBeUndefined();
  });

  test("skips a field that does not read as an argument", () => {
    expect(providerArg({ verbose: true, blank: "  ", list: [], id: "j-1" })).toBe("j-1");
  });

  test("falls back to the first absolute path when every field is one", () => {
    expect(providerArg({ root: "~/repo", cwd: "/repo" })).toBe("~/repo");
  });

  test.each([{}, ["x"], null, undefined, "text", 3])("has no argument for %p", (input) => {
    expect(providerArg(input)).toBeUndefined();
  });
});
