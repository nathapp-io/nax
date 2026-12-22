/**
 * Mocha spec-reporter output parser (also covers Cypress, which uses Mocha's
 * reporter). Pure function — no I/O, no throws.
 *
 * Failure detail blocks are parsed only from the region after the "N failing"
 * summary line, so the inline tree's "N) name" markers are not double-counted.
 */
import { isDroppedOutputLine } from "../utils/bounded-text";
import { type TestFailure, type TestSummary, UNKNOWN_TEST_FILE } from "./types";

const MAX_STACK_LINES = 5;

export function parseMochaOutput(output: string): TestSummary {
  return {
    passed: lastMatchCount(output, /(\d+)\s+passing\b/g),
    failed: lastMatchCount(output, /(\d+)\s+failing\b/g),
    failures: extractMochaFailures(output),
  };
}

// BUG-15: mocha/cypress emit a running "N passing"/"N failing" progress line
// per spec, then the true totals in a final summary. Using the first match
// (output.match()) let an early spec's "0 passing" win over the real final
// count — matchAll + last match picks up the summary instead.
function lastMatchCount(output: string, re: RegExp): number {
  const matches = Array.from(output.matchAll(re));
  if (matches.length === 0) return 0;
  return Number.parseInt(matches[matches.length - 1][1], 10);
}

/** The next failure's own header, or the point where captured output was dropped. */
function endsFailureBlock(line: string): boolean {
  return /^\s*\d+\)\s+/.test(line) || isDroppedOutputLine(line);
}

function extractMochaFailures(output: string): TestFailure[] {
  const failingIdx = output.search(/^\s*\d+\s+failing\b/m);
  if (failingIdx === -1) return [];
  const lines = output.slice(failingIdx).split("\n");
  const failures: TestFailure[] = [];

  for (let i = 1; i < lines.length; i++) {
    const header = lines[i].match(/^\s*(\d+)\)\s+(.+)$/);
    if (!header) continue;
    const testName = header[2].replace(/:\s*$/, "").trim();

    let file = UNKNOWN_TEST_FILE;
    let error = "";
    const stackTrace: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (endsFailureBlock(line)) break;
      const at = line.match(/at\s+.*\(([^)]+):(\d+):(\d+)\)/);
      if (at) {
        if (file === UNKNOWN_TEST_FILE) file = at[1];
        if (stackTrace.length < MAX_STACK_LINES) stackTrace.push(`${at[1]}:${at[2]}`);
        continue;
      }
      if (!error && line.trim()) error = line.trim();
    }
    failures.push({ file, testName, error: error || "Unknown error", stackTrace });
  }
  return failures;
}
