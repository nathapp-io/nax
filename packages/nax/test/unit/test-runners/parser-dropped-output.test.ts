/**
 * Output past the capture budget loses its middle (`createBoundedText`). A file header lost with it
 * must not leave the parsers blaming the last file the kept head happened to name.
 */
import { describe, expect, test } from "bun:test";
import { parseMochaOutput, parseRustTestOutput, parseTestOutput } from "@/test-runners";
import { createBoundedText } from "@/utils/bounded-text";

/** `output` as a capture keeps it: the ends of `head` and `tail`, and nothing of what lies between. */
function captureEnds(head: string, tail: string): string {
  const captured = createBoundedText({ headChars: head.length, tailChars: tail.length });
  captured.append(`${head}${"dropped line\n".repeat(20)}${tail}`);
  return captured.text();
}

describe("bun output with a dropped middle", () => {
  const head = "bun test v1.4.4\n\ntest/first.test.ts:\nerror: from the first file\n";

  test("reports the file as unknown when the failure's header was dropped", () => {
    const summary = parseTestOutput(
      captureEnds(
        head,
        "error: boom\n(fail) breaks [1.00ms]\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [5.00ms]\n",
      ),
    );

    expect(summary.failed).toBe(1);
    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0]).toMatchObject({ file: "unknown", testName: "breaks", error: "boom" });
  });

  test("never reads the marker or the head as the failure's message", () => {
    const summary = parseTestOutput(
      captureEnds(head, "(fail) breaks [1.00ms]\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [5.00ms]\n"),
    );

    expect(summary.failures[0]?.error).toBe('no assertion message captured for "breaks"');
  });

  test("names the file again from the first header after the cut", () => {
    const summary = parseTestOutput(
      captureEnds(
        head,
        "test/third.test.ts:\nerror: boom\n(fail) breaks [1.00ms]\n\n 1 pass\n 1 fail\nRan 2 tests across 2 files. [5.00ms]\n",
      ),
    );

    expect(summary.failures[0]?.file).toBe("test/third.test.ts");
  });
});

describe("jest output with a dropped middle", () => {
  test("reports the file as unknown when the failure's header was dropped", () => {
    const summary = parseTestOutput(
      captureEnds(
        "PASS src/first.spec.ts\n",
        "  ● suite > breaks\n\n    expected 1 to be 2\n\nTests:       1 failed, 1 passed, 2 total\n",
      ),
    );

    expect(summary.failed).toBe(1);
    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0]).toMatchObject({
      file: "unknown",
      testName: "suite > breaks",
      error: "expected 1 to be 2",
    });
  });

  test("never reads the marker or what follows it as the failure's message", () => {
    const summary = parseTestOutput(
      captureEnds(
        "FAIL src/first.spec.ts\n  ● suite > breaks\n",
        "unrelated text\nTests:       1 failed, 1 passed, 2 total\n",
      ),
    );

    expect(summary.failures[0]).toMatchObject({ file: "src/first.spec.ts", error: "Unknown error" });
  });

  test("resets the file when the head ends on a Console section header", () => {
    const summary = parseTestOutput(
      captureEnds(
        "PASS src/first.spec.ts\n  ● Console",
        "  ● suite > breaks\n\n    boom\n\nTests:       1 failed, 1 passed, 2 total\n",
      ),
    );

    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0]).toMatchObject({ file: "unknown", testName: "suite > breaks" });
  });
});

describe("mocha output with a dropped middle", () => {
  test("ends a failure's block at the cut", () => {
    const summary = parseMochaOutput(
      captureEnds(
        "  1 passing (2ms)\n  1 failing\n\n  1) suite breaks:\n",
        "      at other (test/other.spec.js:9:1)\n",
      ),
    );

    expect(summary.failures).toEqual([
      { file: "unknown", testName: "suite breaks", error: "Unknown error", stackTrace: [] },
    ]);
  });
});

describe("cargo output with a dropped middle", () => {
  test("ends a failure's block at the cut", () => {
    const summary = parseRustTestOutput(
      captureEnds(
        "---- tests::breaks stdout ----\n",
        "thread 'tests::other' panicked at src/other.rs:9:5:\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;\n",
      ),
    );

    expect(summary.failures).toEqual([
      { file: "unknown", testName: "tests::breaks", error: "Unknown error", stackTrace: [] },
    ]);
  });
});
