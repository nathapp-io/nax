import { describe, expect, test } from "bun:test";
import { contentLines } from "@/tui/chat/card-text";

describe("contentLines", () => {
  test("AC-1 removes trailing empty lines", () => {
    expect(contentLines("a\nb\n\n")).toEqual(["a", "b"]);
  });

  test("AC-2 removes trailing whitespace-only lines", () => {
    expect(contentLines("a\n\n  \n")).toEqual(["a"]);
  });

  test("AC-3 preserves inner blank lines", () => {
    expect(contentLines("a\n\nb\n")).toEqual(["a", "", "b"]);
  });

  test("AC-4 returns no lines for blank-only text", () => {
    expect(contentLines("\n \n")).toEqual([]);
  });
});
