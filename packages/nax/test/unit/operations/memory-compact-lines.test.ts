/**
 * memory-compact-plain-replies US-001 — the line reader for the select reply.
 */
import { describe, expect, test } from "bun:test";
import { MEMORY_FORGET_REASON_MAX_CHARS } from "@nathapp/nax-agent";
import { compactNote } from "@test/helpers";
import { readMemoryCompactSelectionLines } from "@/operations";

const candidates = [compactNote("a"), compactNote("b"), compactNote("c"), compactNote("r", { type: "reference" })];
const withD = [...candidates, compactNote("d")];

const read = (text: string, notes = candidates) => readMemoryCompactSelectionLines(text, notes);
const slugs = (text: string) => read(text)?.retire.map((r) => r.slug);

describe("readMemoryCompactSelectionLines", () => {
  test("AC-1: reads a retire and a merge", () => {
    expect(read("RETIRE a | shipped in v2\nMERGE b, c -> bc | one line")).toEqual({
      retire: [{ slug: "a", reason: "shipped in v2" }],
      merge: [{ from: ["b", "c"], into: { slug: "bc", type: "project", description: "one line" } }],
      skipped: [],
    });
  });

  test("AC-2: tolerates list markers, backticks and bold", () => {
    expect(slugs("- retire `a` | done\n2. RETIRE b | done\n**RETIRE:** c | done")).toEqual(["a", "b", "c"]);
  });

  test("a keyword glued to digits is not an action; spaced is", () => {
    const notes = [compactNote("2026")];
    expect(read("RETIRE2026 | label", notes)).toBeNull();
    expect(read("RETIRE 2026 | label", notes)?.retire.map((r) => r.slug)).toEqual(["2026"]);
  });

  test("AC-3: tolerates CRLF", () => {
    const result = read("RETIRE a | done\r\nRETIRE b | done\r\n");
    expect(result?.retire.map((r) => r.reason)).toEqual(["done", "done"]);
  });

  test("AC-4: a later pipe belongs to the reason", () => {
    expect(read("RETIRE a | uses a | b pipe")?.retire[0]?.reason).toBe("uses a | b pipe");
  });

  test("AC-5: quotes and backslashes in the reason are unchanged", () => {
    const reason = 'the "nax run" flow shipped, see C:\\work';
    expect(read(`RETIRE a | ${reason}`)?.retire[0]?.reason).toBe(reason);
  });

  test("AC-6: prose and blank lines are ignored and not reported", () => {
    const result = read("Here is the plan:\n\nRETIRE a | done\nThat is all.");
    expect(result?.retire).toHaveLength(1);
    expect(result?.skipped).toEqual([]);
  });

  test("AC-7: prose starting with Merge and no pipe is ignored", () => {
    const result = read("Merge these notes when ready\nRETIRE a | done");
    expect(result?.retire).toHaveLength(1);
    expect(result?.skipped).toEqual([]);
  });

  test("AC-8: NONE alone is an empty selection", () => {
    expect(read("NONE")).toEqual({ retire: [], merge: [], skipped: [] });
  });

  test("AC-9: NONE beside an action line has no effect", () => {
    expect(slugs("NONE\nRETIRE a | done")).toEqual(["a"]);
  });

  test("AC-10: no action line and no NONE is null", () => {
    expect(read("I cannot help")).toBeNull();
  });

  test("AC-11: a RETIRE with no reason is skipped", () => {
    const result = read("RETIRE a\nRETIRE b | done");
    expect(result?.retire.map((r) => r.slug)).toEqual(["b"]);
    expect(result?.skipped).toEqual([{ line: 1, text: "RETIRE a", reason: 'no reason after "|"' }]);
  });

  // #3155: the retire reason is a forget reason, so its limit is checked per line, not over the whole plan.
  test("a RETIRE whose reason is over the forget reason limit is skipped, and its slug stays free", () => {
    const long = "x".repeat(MEMORY_FORGET_REASON_MAX_CHARS + 1);
    const result = read(`RETIRE a | ${long}\nRETIRE b | done\nMERGE a, c -> ac | d`);
    expect(result?.retire.map((r) => r.slug)).toEqual(["b"]);
    expect(result?.merge.map((m) => m.into.slug)).toEqual(["ac"]);
    expect(result?.skipped.map((s) => [s.line, s.reason])).toEqual([
      [1, `retire "a": reason must be at most ${MEMORY_FORGET_REASON_MAX_CHARS} characters`],
    ]);
  });

  test("a RETIRE whose reason holds a control character is skipped", () => {
    const result = read("RETIRE a | done\u0007\nRETIRE b | done");
    expect(result?.retire.map((r) => r.slug)).toEqual(["b"]);
    expect(result?.skipped.map((s) => s.reason)).toEqual([
      'retire "a": reason must not contain a line break or control character',
    ]);
  });

  test("AC-12: a non-candidate slug is skipped", () => {
    const result = read("RETIRE zz | done\nRETIRE a | done");
    expect(result?.retire.map((r) => r.slug)).toEqual(["a"]);
    expect(result?.skipped.map((s) => s.reason)).toEqual(['"zz" is not a candidate note']);
  });

  test("AC-13: a slug named by an earlier accepted line is skipped", () => {
    const result = read("RETIRE a | done\nMERGE a, b -> ab | d");
    expect(result?.retire.map((r) => r.slug)).toEqual(["a"]);
    expect(result?.merge).toEqual([]);
    expect(result?.skipped).toEqual([
      { line: 2, text: "MERGE a, b -> ab | d", reason: '"a" is already named by an earlier line' },
    ]);
  });

  test("AC-14: a source twice in one line is skipped", () => {
    const result = read("MERGE a, a -> x | d\nRETIRE c | done");
    expect(result?.skipped).toEqual([
      { line: 1, text: "MERGE a, a -> x | d", reason: '"a" is named twice in this line' },
    ]);
  });

  test("AC-15: sources of different types are skipped", () => {
    const result = read("MERGE a, r -> ar | d\nRETIRE c | done");
    expect(result?.retire.map((r) => r.slug)).toEqual(["c"]);
    expect(result?.skipped.map((s) => s.reason)).toEqual(["the sources are of different types"]);
  });

  test("AC-16: a merge of one source is skipped", () => {
    const result = read("MERGE a -> x | d\nRETIRE c | done");
    expect(result?.skipped).toEqual([
      { line: 1, text: "MERGE a -> x | d", reason: "a merge needs at least 2 sources" },
    ]);
  });

  test("AC-17: a merge with no -> is skipped", () => {
    const result = read("MERGE a, b | d\nRETIRE c | done");
    expect(result?.skipped).toEqual([{ line: 1, text: "MERGE a, b | d", reason: 'no "->" target' }]);
  });

  test("AC-18: an invalid target slug is skipped", () => {
    const result = read("MERGE a, b -> Bad_Slug | d\nRETIRE c | done");
    expect(result?.skipped.map((s) => s.reason)).toEqual(['"Bad_Slug" is not a valid slug']);
  });

  test("AC-19: a target already used by an earlier merge is skipped", () => {
    const result = read("MERGE a, b -> x | d1\nMERGE c, d -> x | d2", withD);
    expect(result?.merge).toEqual([{ from: ["a", "b"], into: { slug: "x", type: "project", description: "d1" } }]);
    expect(result?.skipped).toEqual([
      { line: 2, text: "MERGE c, d -> x | d2", reason: '"x" is already the target of an earlier line' },
    ]);
  });

  test("AC-20: a target equal to one of its sources is allowed", () => {
    const result = read("MERGE a, b -> a | d");
    expect(result?.merge).toHaveLength(1);
    expect(result?.merge[0]?.into.slug).toBe("a");
    expect(result?.skipped).toEqual([]);
  });

  test("AC-21: a skipped line's text is cut to 160 characters", () => {
    const line = `RETIRE a ${"x".repeat(300)}`;
    const result = read(line);
    expect(result?.skipped[0]?.text).toBe(line.slice(0, 160));
    expect(result?.skipped[0]?.text).toHaveLength(160);
  });

  test("AC-22: the reader is exported from the @/operations barrel", async () => {
    const barrel = await import("@/operations");
    expect(typeof barrel.readMemoryCompactSelectionLines).toBe("function");
    expect(barrel.MEMORY_COMPACT_SKIPPED_TEXT_MAX).toBe(160);
    expect(barrel.MEMORY_COMPACT_REPLY_KEEP_MAX).toBe(4000);
  });
});
