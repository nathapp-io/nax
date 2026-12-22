/**
 * Gate command output is captured in a bounded window (US-001).
 *
 * Both gate spawn sites — `runQualityCommand` (`src/quality/runner.ts`) and
 * `executeWithTimeout` (`src/verification/executor.ts`) — read a child's stdout
 * and stderr into one string per stream. These tests drive real children that
 * out-write the window and assert the capture is bounded, the marker names the
 * hole, the tail survives, and the exit/timeout policy is untouched.
 */

import { describe, expect, test } from "bun:test";
import { runQualityCommand } from "@/quality";
import { OUTPUT_HEAD_CHARS, OUTPUT_TAIL_CHARS } from "@/utils/bounded-text";
import { executeWithTimeout } from "@/verification";

/** Head plus tail — the retained budget, with the marker line on top of it. */
const WINDOW_CHARS = OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS;
/** The marker line for a seven-digit count is under 50 characters. */
const MARKER_ALLOWANCE_CHARS = 100;

/** Three million `a` characters, produced without a shell loop. */
const WRITE_THREE_MILLION_A = "printf '%3000000s' '' | tr ' ' a";

describe("gate command output capture is bounded", () => {
  test("AC-8: bounds a 3,000,000-character quality command's stdout and keeps its tail", async () => {
    const result = await runQualityCommand({
      commandName: "test",
      command: `${WRITE_THREE_MILLION_A} && echo END`,
      workdir: import.meta.dir,
    });

    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.output).toContain("[nax] ");
    expect(result.output).toContain("characters of output dropped");
    expect(result.output.length).toBeLessThanOrEqual(WINDOW_CHARS + MARKER_ALLOWANCE_CHARS);
    expect(result.output.replace(/\n$/, "").endsWith("END")).toBe(true);
  }, 30_000);

  test("AC-9: keeps 200,000 characters whole, with no marker line", async () => {
    const result = await runQualityCommand({
      commandName: "lint",
      command: "printf '%200000s' '' | tr ' ' x",
      workdir: import.meta.dir,
    });

    expect(result.success).toBe(true);
    expect(result.output).not.toContain("[nax] ");
    expect(result.output.replace(/\n$/, "")).toBe("x".repeat(200_000));
  }, 30_000);

  test("AC-10: bounds executeWithTimeout output and preserves a non-zero exit code", async () => {
    const result = await executeWithTimeout(`${WRITE_THREE_MILLION_A}; echo FINAL-SUMMARY; exit 1`, 30, undefined, {
      cwd: import.meta.dir,
    });

    expect(result.timeout).toBe(false);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("characters of output dropped");
    expect(result.output).toContain("FINAL-SUMMARY");
    // Both stream windows together, plus the marker line and the join separator.
    expect(result.output?.length ?? 0).toBeLessThan(2_200_000);
  }, 30_000);

  test("AC-11: bounds the output of a command that is killed by its timeout", async () => {
    const result = await executeWithTimeout(`${WRITE_THREE_MILLION_A}; sleep 30`, 1, undefined, {
      cwd: import.meta.dir,
      gracePeriodMs: 500,
      drainTimeoutMs: 500,
    });

    expect(result.timeout).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.output?.length ?? 0).toBeLessThan(2_200_000);
  }, 30_000);
});
