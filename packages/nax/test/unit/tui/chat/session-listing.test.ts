import { describe, expect, test } from "bun:test";
import type { ChatSessionRow } from "@/chat";
import { formatSessionsListing, SESSION_TITLE_COLUMNS } from "@/tui/chat/session-listing";
import { displayWidth } from "@/tui/chat/styled-line";

const NOW_MS = Date.parse("2026-10-26T10:00:00Z");
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const FIVE_MINUTES_AGO = new Date(NOW_MS - FIVE_MINUTES_MS).toISOString();
/** The widest time a listing draws, whatever its row: `NN min ago`. */
const WIDEST_TIME_COLUMNS = 10;
/** The brief's budget for one row: a capped title, a time and a 36-character id. */
const ROW_COLUMNS = 73;
const SESSION_ID_COLUMNS = 36;
const LONG_ID = "fba63185-0000-4000-8000-000000000000";

/** A saved-session row, with the fields a case does not name left at their null defaults. */
function row(overrides: Partial<ChatSessionRow> & Pick<ChatSessionRow, "sessionId">): ChatSessionRow {
  return { title: null, updatedAt: null, ...overrides };
}

/** The listing's lines, for a case that asserts one row per line. */
function lines(rows: readonly ChatSessionRow[]): string[] {
  return formatSessionsListing(rows, NOW_MS).split("\n");
}

describe("formatSessionsListing", () => {
  test("AC-1 an empty list says there are none", () => {
    expect(formatSessionsListing([], 0)).toBe("no saved sessions in this directory");
  });

  test("AC-2 lists the title, the relative time and the full id in two columns", () => {
    // The widest title is `first title` (11) and the widest time `5 min ago` (9), so the
    // second row pads `a` to 11 columns and `-` to 9 before its id.
    expect(
      lines([
        row({ sessionId: "abc", title: "first title", updatedAt: FIVE_MINUTES_AGO }),
        row({ sessionId: "def", title: "a" }),
      ]),
    ).toEqual(["first title  5 min ago  abc", `${"a".padEnd(11)}  ${"-".padEnd(9)}  def`]);
  });

  test("AC-3 a held session ends its row with the pid holding it", () => {
    const [line] = lines([row({ sessionId: "abc", title: "first title", heldByPid: 4242 })]);
    expect(line?.endsWith("  in use by pid 4242")).toBe(true);
  });

  test("AC-4 a title wider than the cap is cut to 23 columns plus an ellipsis", () => {
    const [line] = lines([row({ sessionId: "abc", title: "t".repeat(50) })]);
    expect(line?.startsWith(`${"t".repeat(SESSION_TITLE_COLUMNS - 1)}…`)).toBe(true);
    // The 24th column is the ellipsis, not another `t`: the title is never wider than the cap.
    expect(line).not.toContain("t".repeat(SESSION_TITLE_COLUMNS));
  });

  test("AC-5 a null title reads untitled and the id's first eight characters", () => {
    expect(lines([row({ sessionId: "fba63185-0000" })])[0]).toBe("untitled fba63185  -  fba63185-0000");
  });

  test("AC-6 wide and narrow titles pad to the same columns, so both times start at column 6", () => {
    const drawn = lines([row({ sessionId: "a", title: "日本" }), row({ sessionId: "b", title: "ab" })]);
    // 日本 is four display columns, so `ab` is padded to four and the gap puts both at 6.
    expect(drawn).toEqual(["日本  -  a", "ab    -  b"]);
    for (const line of drawn) expect(displayWidth(line.slice(0, line.indexOf("  -  ")))).toBe(4);
  });

  test("AC-7 a title carrying a line break stays on one row", () => {
    expect(lines([row({ sessionId: "abc", title: "two\nlines" })])).toEqual(["two lines  -  abc"]);
  });

  test("AC-8 a capped title, a time and a 36-character id fit 73 columns", () => {
    const drawn = lines([row({ sessionId: LONG_ID, title: "t".repeat(50), updatedAt: FIVE_MINUTES_AGO })]);
    expect(LONG_ID).toHaveLength(SESSION_ID_COLUMNS);
    expect(WIDEST_TIME_COLUMNS).toBe(displayWidth("59 min ago"));
    expect(drawn).toEqual([`${"t".repeat(SESSION_TITLE_COLUMNS - 1)}…  5 min ago  ${LONG_ID}`]);
    expect(displayWidth(drawn[0] ?? "")).toBeLessThanOrEqual(ROW_COLUMNS);
  });
});
