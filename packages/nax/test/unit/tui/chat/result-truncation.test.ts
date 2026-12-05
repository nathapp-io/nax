/**
 * The model-facing truncation marker (chat-transcript-readability US-002).
 *
 * `splitTruncationMarker` takes the marker line nax-agent appends to a truncated tool
 * result off that result, and `truncationRow` says the same thing in one short row. Both
 * are pure and leaf-only, so the card model can use them without joining a cycle.
 *
 * The three shapes are the ones `packages/nax-agent/src/tools/spill.ts` writes
 * (`markerShapes`), widest first: naming the spill file, naming only the counts, and bare.
 */
import { describe, expect, test } from "bun:test";
import { splitTruncationMarker, truncationRow } from "@/tui/chat/result-truncation";

/** The widest shape: what a successful spill writes, path and both counts. */
const SPILL_MARKER =
  "... [truncated: full output at .nax/scratchpad/spill/Bash-c1.txt (open with Read or ScratchpadRead); showing 2178 of 2879 bytes]";
/** The counted shape: both counts, no path, because no spill file is there to name. */
const COUNTED_MARKER = "... [truncated: showing 10 of 20 bytes]";
/** The bare shape: a byte budget too small for any count. */
const BARE_MARKER = "... [truncated]";

describe("splitTruncationMarker", () => {
  test("AC-1 takes the spill-path marker off the text and reports both counts", () => {
    expect(splitTruncationMarker(`a\n${SPILL_MARKER}`)).toEqual({
      body: "a",
      marker: { shownBytes: 2178, totalBytes: 2879 },
    });
  });

  test("AC-2 removes a marker line between two body lines and keeps the body's line break", () => {
    expect(splitTruncationMarker(`exit 0\n${COUNTED_MARKER}\nl1`)).toEqual({
      body: "exit 0\nl1",
      marker: { shownBytes: 10, totalBytes: 20 },
    });
  });

  test("AC-3 reports an empty marker for the bare shape", () => {
    expect(splitTruncationMarker(`a\n${BARE_MARKER}`)).toEqual({ body: "a", marker: {} });
  });

  test("AC-4 returns text with no marker unchanged and names no marker", () => {
    expect(splitTruncationMarker("a\nb")).toEqual({ body: "a\nb" });
  });

  test("AC-5 leaves a line that merely contains the word among other text alone", () => {
    expect(splitTruncationMarker("see ... [truncated] here")).toEqual({ body: "see ... [truncated] here" });
  });

  test("removes only the first marker line", () => {
    expect(splitTruncationMarker(`a\n${BARE_MARKER}\nb\n${COUNTED_MARKER}`)).toEqual({
      body: `a\nb\n${COUNTED_MARKER}`,
      marker: {},
    });
  });

  test("returns an empty body when the marker is the whole text", () => {
    expect(splitTruncationMarker(BARE_MARKER)).toEqual({ body: "", marker: {} });
  });

  test("leaves a marker shape with a count missing alone", () => {
    const partial = "... [truncated: showing 10 bytes]";
    expect(splitTruncationMarker(`a\n${partial}`)).toEqual({ body: `a\n${partial}` });
  });
});

describe("truncationRow", () => {
  test("AC-6 reports both counts when the marker carried them", () => {
    expect(truncationRow({ shownBytes: 2178, totalBytes: 2879 })).toBe("… truncated · showing 2178 of 2879 bytes");
  });

  test("AC-7 says only that the result was truncated when there is no marker", () => {
    expect(truncationRow(undefined)).toBe("… truncated");
  });

  test("AC-8 says only that the result was truncated for a marker with no counts", () => {
    expect(truncationRow({})).toBe("… truncated");
  });

  test("says only that the result was truncated when just one count is known", () => {
    expect(truncationRow({ shownBytes: 10 })).toBe("… truncated");
    expect(truncationRow({ totalBytes: 20 })).toBe("… truncated");
  });
});
