/**
 * Display-column measurement and padding — the non-TUI helper a listing aligns its columns
 * with (chat-polish B2). A CJK character draws two cells, so measuring by `String.length`
 * shifts every column after a Unicode name.
 */
import { describe, expect, test } from "bun:test";
import { columnWidth, padToColumns, widestColumns } from "@/utils/text-columns";

describe("columnWidth", () => {
  test("measures ASCII by its characters", () => {
    expect(columnWidth("kit")).toBe(3);
  });

  test("counts a CJK character as two cells", () => {
    expect(columnWidth("日本")).toBe(4);
  });

  test("has no width for an empty text", () => {
    expect(columnWidth("")).toBe(0);
  });
});

describe("padToColumns", () => {
  test("pads an ASCII text to the requested width", () => {
    expect(padToColumns("kit", 4)).toBe("kit ");
  });

  test("pads a wide text by the cells it draws, not by its length", () => {
    expect(padToColumns("日本", 4)).toBe("日本");
    expect(padToColumns("ab", 4)).toBe("ab  ");
  });

  test("leaves a text at or past the width alone", () => {
    expect(padToColumns("longname", 4)).toBe("longname");
  });
});

describe("widestColumns", () => {
  test("reports the widest of the texts in display columns", () => {
    expect(widestColumns(["kit", "日本", "longname"])).toBe(8);
  });

  test("reports nothing for no texts", () => {
    expect(widestColumns([])).toBe(0);
  });
});
