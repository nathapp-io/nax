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
import { TOOL_RESULT_PREVIEW_BYTES, toolResultPreview } from "@nathapp/nax-agent";
import { filledPreviewCap, splitTruncationMarker, truncationRow } from "@/tui/chat/result-truncation";

/** The widest shape: what a successful spill writes, path and both counts. */
const SPILL_MARKER =
  "... [truncated: full output at .nax/scratchpad/spill/Bash-c1.txt (open with Read or ScratchpadRead); showing 2178 of 2879 bytes]";
/** The counted shape: both counts, no path, because no spill file is there to name. */
const COUNTED_MARKER = "... [truncated: showing 10 of 20 bytes]";
/** The bare shape: a byte budget too small for any count. */
const BARE_MARKER = "... [truncated]";
/** The spill-path marker as the preview cap leaves it: cut inside the path, no closing bracket. */
const CUT_SPILL_MARKER =
  "... [truncated: full output at .nax/scratchpad/spill/acme__get-c1.txt (open with Read or Scrat";
/** The counted marker as the preview cap leaves it: cut between the two byte counts. */
const CUT_COUNTED_MARKER = "... [truncated: showing 2178 of 287";

/**
 * A preview the byte cap cut: filler up to the cap, then `a`, then `tail` as its last lines.
 * Only a preview that filled the cap can carry a marker fragment, so every fragment case
 * fills it — the padding is what the cap cut off the result.
 */
function cappedPreview(tail: string): string {
  const text = `a\n${tail}`;
  const filler = TOOL_RESULT_PREVIEW_BYTES - Buffer.byteLength(text, "utf8") - 1;
  return `${"z".repeat(filler)}\n${text}`;
}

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

describe("splitTruncationMarker at the preview boundary", () => {
  test("B2 takes a spill-path marker the preview cap cut in half off the text", () => {
    const split = splitTruncationMarker(cappedPreview(CUT_SPILL_MARKER));
    expect(split.body.endsWith("\na")).toBe(true);
    expect(split.body).not.toContain("[truncated");
    expect(split.marker).toEqual({});
  });

  test.each([
    "",
    "/my work/[project]/",
    "C:\\my work\\",
    "/tmp/.nax/scratchpad/spill/workspace/",
    "/root/.nax/scratchpad/spill/Bash-c1.txt.backup/work/",
    "/work\u2028tree/",
  ])('recognizes every cut of a spill marker rooted at "%s"', (root) => {
    const marker = SPILL_MARKER.replace(".nax", `${root}.nax`);
    expect(splitTruncationMarker(marker)).toEqual({ body: "", marker: { shownBytes: 2178, totalBytes: 2879 } });
    for (let end = 1; end < marker.length; end += 1) {
      expect(splitTruncationMarker(cappedPreview(marker.slice(0, end))).marker).toEqual({});
    }
  });

  test("B2 takes a counted marker the cap cut between its two counts off the text", () => {
    const split = splitTruncationMarker(cappedPreview(CUT_COUNTED_MARKER));
    expect(split.body.endsWith("\na")).toBe(true);
    expect(split.marker).toEqual({});
  });

  test("B2 keeps a last line that opens like a marker and carries other text", () => {
    const line = "... [truncated] here";
    expect(splitTruncationMarker(`a\n${line}`)).toEqual({ body: `a\n${line}` });
  });

  test("B2 keeps a cut marker fragment that is not the text's last line", () => {
    const text = cappedPreview(`${CUT_SPILL_MARKER}\nb`);
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test("B2 keeps the text whole when a marker the cap cut never filled the cap", () => {
    expect(splitTruncationMarker(`a\n${CUT_SPILL_MARKER}`)).toEqual({ body: `a\n${CUT_SPILL_MARKER}` });
  });
});

describe("a last line that only looks like a marker the cap cut", () => {
  test.each(["bytes", "bytes]"])('keeps a template spill filename in a marker ending in "%s"', (ending) => {
    const text = cappedPreview(
      `... [truncated: full output at .nax/scratchpad/spill/<tool>-<call>.txt (open with Read or ScratchpadRead); showing 2 of 10 ${ending}`,
    );
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test("B3 keeps ordinary output whose last line starts like a marker", () => {
    const text = "normal output\n... [truncated text is documented here";
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test("B3 keeps ordinary output at the cap whose last line no marker shape starts", () => {
    const text = cappedPreview("... [truncated text is documented here");
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test("B3 keeps a line that opens like a marker and goes on in its own words", () => {
    const text = cappedPreview("... [truncated because the log is long");
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test("B3 keeps a line whose count never starts where a shape's count goes", () => {
    const text = cappedPreview("... [truncated: showing nope");
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test.each(["] this is ordinary documentation", " (open with Read or ScratchpadRead); showing nope"])(
    "keeps a capped spill-path lookalike with an incompatible suffix: %s",
    (suffix) => {
      const text = cappedPreview(`... [truncated: full output at .nax/scratchpad/spill/x.txt${suffix}`);
      expect(splitTruncationMarker(text)).toEqual({ body: text });
    },
  );

  test.each(["", "/abs/root/", "/tmp/.nax/scratchpad/spill/workspace/"])(
    'keeps a closed spill-path marker under root "%s" followed by text with a slash',
    (root) => {
      const line = `... [truncated: full output at ${root}.nax/scratchpad/spill/Bash-c1.txt (open with Read or ScratchpadRead); showing 2 of 10 bytes] — see docs/markers`;
      const text = cappedPreview(line);
      expect(splitTruncationMarker(text)).toEqual({ body: text });
    },
  );

  test("keeps a whole line naming a path the producer cannot write, short or at the cap", () => {
    const line =
      "... [truncated: full output at /abs/.nax/scratchpad/spill/<tool>-<call>.txt (open with Read or ScratchpadRead); showing 2 of 10 bytes]";
    expect(splitTruncationMarker(`a\n${line}`)).toEqual({ body: `a\n${line}` });
    expect(splitTruncationMarker(cappedPreview(line))).toEqual({ body: cappedPreview(line) });
  });

  test.each([
    "C:\\repo\\.nax\\scratchpad\\spill\\Read-c3.txt | example",
    "/abs/.nax/scratchpad/spill/<tool>-<call>.txt (open with Read or ScratchpadRead); showing 2 of 10 bytes",
  ])("keeps a capped line that names a spill path and is not a marker: %s", (tail) => {
    const text = cappedPreview(`... [truncated: full output at ${tail}`);
    expect(splitTruncationMarker(text)).toEqual({ body: text });
  });

  test.each(["C:notes", ".nax/scratchpad/spill/.txt"])(
    "keeps a capped line whose path no producer path starts: %s",
    (path) => {
      const text = cappedPreview(`... [truncated: full output at ${path}`);
      expect(splitTruncationMarker(text)).toEqual({ body: text });
    },
  );

  test("takes a marker whose root holds a spill directory, cut inside the real one", () => {
    const split = splitTruncationMarker(
      cappedPreview("... [truncated: full output at /tmp/.nax/scratchpad/spill/workspace/.nax/scratchp"),
    );
    expect(split.marker).toEqual({});
    expect(split.body).not.toContain("scratchp");
  });

  test("B3 takes a fragment cut inside a shape's fixed text, not only inside its path", () => {
    const split = splitTruncationMarker(
      cappedPreview("... [truncated: full output at .nax/scratchpad/spill/x.txt (open"),
    );
    expect(split.marker).toEqual({});
    expect(split.body).not.toContain("open");
  });
});

describe("filledPreviewCap", () => {
  test("B1 counts a preview the cap cut short at an ASCII boundary", () => {
    expect(filledPreviewCap("x".repeat(TOOL_RESULT_PREVIEW_BYTES))).toBe(true);
  });

  test("B1 leaves a preview clear of the cap alone", () => {
    expect(filledPreviewCap("x".repeat(TOOL_RESULT_PREVIEW_BYTES - 4))).toBe(false);
  });

  test("B1 counts the preview the real producer cut inside a multibyte codepoint", () => {
    const content = JSON.stringify({ a: 1, b: "日".repeat(2000) });
    const preview = toolResultPreview(content);
    expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(TOOL_RESULT_PREVIEW_BYTES);
    expect(Buffer.byteLength(preview, "utf8")).toBeLessThan(TOOL_RESULT_PREVIEW_BYTES);
    expect(filledPreviewCap(preview)).toBe(true);
  });

  test("B1 leaves a multibyte preview the producer kept whole alone", () => {
    const content = `日${"x".repeat(TOOL_RESULT_PREVIEW_BYTES - 7)}`;
    expect(Buffer.byteLength(content, "utf8")).toBe(TOOL_RESULT_PREVIEW_BYTES - 4);
    expect(toolResultPreview(content)).toBe(content);
    expect(filledPreviewCap(toolResultPreview(content))).toBe(false);
  });
});
