/**
 * compact-skipped-lines.test.ts — how `compactProjectMemory` carries the line reader's
 * outcome (US-002): skipped lines reach the preview, an unreadable reply keeps its text,
 * and a selection with nothing usable never reaches a merge call or the host.
 */

import { describe, expect, test } from "bun:test";
import {
  COMPACT_CANDIDATES,
  COMPACT_FACTS,
  COMPACT_PENDING_NOTE,
  compactNote,
  makeCompactProjectHarness,
  withDepsRestore,
} from "@test/helpers";
import { _compactProjectDeps, compactProjectMemory } from "@/memory";
import { type MemoryCompactSelection, readMemoryCompactSelectionLines } from "@/operations";
import { buildMemoryCompactPrompt } from "@/prompts";

const RETIRE_ALPHA = { slug: "alpha", reason: "x" };
const SKIPPED_ZZ = { line: 2, text: "RETIRE zz | x", reason: '"zz" is not a candidate note' };

function selection(overrides: Partial<MemoryCompactSelection>): MemoryCompactSelection {
  return { retire: [], merge: [], skipped: [], ...overrides };
}

function mergeCalls(h: ReturnType<typeof makeCompactProjectHarness>): number {
  return h.calls.dispatch.filter((d) => d.op.name === "memory-compact-merge").length;
}

describe("compactProjectMemory skipped lines", () => {
  withDepsRestore(_compactProjectDeps);

  test("AC-8: a dry run's preview carries the skipped lines and the accepted retire", async () => {
    const h = makeCompactProjectHarness({
      dryRun: true,
      selectReply: { kind: "reply", value: selection({ retire: [RETIRE_ALPHA], skipped: [SKIPPED_ZZ] }) },
    });
    const outcome = await compactProjectMemory(h.input);
    if (outcome.kind !== "dry-run") throw new Error(`expected dry-run, got ${outcome.kind}`);
    expect(outcome.preview.skipped).toEqual([SKIPPED_ZZ]);
    expect(outcome.preview.plan.retire).toEqual([RETIRE_ALPHA]);
  });

  test("AC-9: a selection with no skipped line previews skipped: []", async () => {
    const h = makeCompactProjectHarness({
      dryRun: true,
      selectReply: { kind: "reply", value: selection({ retire: [RETIRE_ALPHA] }) },
    });
    const outcome = await compactProjectMemory(h.input);
    if (outcome.kind !== "dry-run") throw new Error(`expected dry-run, got ${outcome.kind}`);
    expect(outcome.preview.skipped).toEqual([]);
  });

  test("AC-10: no retire, no merge and one skipped line answers invalid with the line's reason", async () => {
    const h = makeCompactProjectHarness({
      selectReply: {
        kind: "reply",
        value: selection({ skipped: [{ line: 1, text: "RETIRE alpha |", reason: 'no reason after "|"' }] }),
      },
    });
    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "invalid",
      reasons: ['line 1: no reason after "|"'],
    });
  });

  test("AC-11: every action line skipped makes no merge dispatch", async () => {
    const h = makeCompactProjectHarness({
      selectReply: { kind: "reply", value: selection({ skipped: [SKIPPED_ZZ] }) },
    });
    await compactProjectMemory(h.input);
    expect(mergeCalls(h)).toBe(0);
    expect(h.calls.apply).toEqual([]);
  });

  test("AC-12: an unparseable reply's text reaches the outcome", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "unparseable", reply: "I cannot help" } });
    expect(await compactProjectMemory(h.input)).toEqual({ kind: "unparseable", reply: "I cannot help" });
  });

  test("AC-13: an unparseable reply with no text leaves the outcome without a reply key", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "unparseable" } });
    const outcome = await compactProjectMemory(h.input);
    expect(outcome).toEqual({ kind: "unparseable" });
    expect("reply" in outcome).toBe(false);
  });

  test("AC-14: a NONE selection answers nothing-to-compact with the fill", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "reply", value: selection({}) } });
    expect(await compactProjectMemory(h.input)).toEqual({ kind: "nothing-to-compact", fill: 0.5 });
  });

  test("AC-15: a NONE selection makes no merge dispatch", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "reply", value: selection({}) } });
    await compactProjectMemory(h.input);
    expect(mergeCalls(h)).toBe(0);
  });

  test("AC-17/18: a reply with no action line makes no merge call and writes nothing", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "unparseable", reply: "hello" } });
    await compactProjectMemory(h.input);
    expect(mergeCalls(h)).toBe(0);
    expect(h.calls.apply).toEqual([]);
    expect(h.calls.confirm).toEqual([]);
  });

  // Revised by #3152: the merge's own fault drops that merge, with the validator's reason, before any merge call.
  test("AC-19: a merge into an existing non-source slug keeps the validator's reasons", async () => {
    const h = makeCompactProjectHarness({
      candidates: COMPACT_CANDIDATES,
      projectNotes: [...COMPACT_CANDIDATES, COMPACT_PENDING_NOTE],
      selectReply: {
        kind: "reply",
        value: selection({
          merge: [{ from: ["beta", "gamma"], into: { slug: "delta", type: "project", description: "d" } }],
        }),
      },
    });
    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "merges-failed",
      dropped: [
        {
          from: ["beta", "gamma"],
          into: "delta",
          reason: 'rejected: merge target "delta": the slug already exists and is not one of the merge\'s own sources',
        },
      ],
    });
    expect(mergeCalls(h)).toBe(0);
  });

  test("AC-20: a select reply stopped at the output limit answers truncated", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "truncated" } });
    expect(await compactProjectMemory(h.input)).toEqual({ kind: "truncated" });
  });
});

describe("select prompt example lines (AC-7)", () => {
  test("the RETIRE and MERGE examples read back as one retire, one merge and no skipped line", () => {
    const prompt = buildMemoryCompactPrompt({
      notes: COMPACT_CANDIDATES,
      features: COMPACT_FACTS.features,
      branches: [],
      commits: [],
      fillPercent: 50,
      targetPercent: 65,
    });
    const lines = prompt.slice(prompt.indexOf("## Reply")).split("\n");
    const retire = lines.find((l) => l.startsWith("RETIRE "));
    const merge = lines.find((l) => l.startsWith("MERGE "));
    if (retire === undefined || merge === undefined) throw new Error("example lines missing");
    const text = [
      retire.replace("<listed slug>", "alpha"),
      merge.replace("<listed slug>", "beta").replace("<listed slug>", "gamma").replace("<slug>", "bc"),
    ].join("\n");
    const read = readMemoryCompactSelectionLines(text, [
      compactNote("alpha"),
      compactNote("beta"),
      compactNote("gamma"),
    ]);
    expect(read?.retire).toHaveLength(1);
    expect(read?.merge).toHaveLength(1);
    expect(read?.merge[0]?.into.slug).toBe("bc");
    expect(read?.skipped).toEqual([]);
  });
});
