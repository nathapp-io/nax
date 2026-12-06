/**
 * A Delete card's summary line (chat-transcript-honesty US-003).
 *
 * nax-agent's Delete result ends with an instruction the model needs and a reader does not:
 * `deleted <path> -- stage the removal by passing the same path to GitCommit`. The card keeps
 * the line's own text and drops everything from the first ` -- `, so the row reads
 * `deleted <path>`. The model's copy of the result is unchanged.
 */
import { describe, expect, test } from "bun:test";
import { deletedSummaryText } from "@/tui/chat/tool-card-delete";

describe("deletedSummaryText", () => {
  test("AC-23 returns the text before the first separator", () => {
    expect(deletedSummaryText("deleted a -- b -- c")).toBe("deleted a");
  });

  test("keeps a line with no separator whole", () => {
    expect(deletedSummaryText("deleted src/a.ts")).toBe("deleted src/a.ts");
  });

  test("reads the first line that has content", () => {
    expect(deletedSummaryText("\n  \ndeleted a -- b")).toBe("deleted a");
  });

  test("has nothing to say for a blank result", () => {
    expect(deletedSummaryText("")).toBeUndefined();
    expect(deletedSummaryText("\n   \n")).toBeUndefined();
  });

  test("keeps the text before a separator that is not surrounded by spaces", () => {
    expect(deletedSummaryText("deleted a --b")).toBe("deleted a --b");
  });
});
