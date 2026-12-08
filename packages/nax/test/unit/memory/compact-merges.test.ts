/**
 * compact-merges.test.ts — one compaction as a select call plus one merge call per group.
 *
 * Covers US-004 AC-5..AC-23: the dispatch order and inputs, the dropped merges and their reasons,
 * the shared CallContext's single close, and the apply carrying only what was written.
 */

import { describe, expect, test } from "bun:test";
import type { MemoryCompactionPlan } from "@nathapp/nax-agent/internal";
import { COMPACT_CANDIDATES, compactNote, makeCompactProjectHarness, withDepsRestore } from "@test/helpers";
import { _compactProjectDeps, compactProjectMemory } from "@/memory";
import { partitionSelectedMerges } from "@/memory/compact-merges";
import { memoryCompactMergeOp, memoryCompactOp } from "@/operations";

const FIRST = {
  from: ["beta", "gamma"],
  into: { slug: "beta-gamma", type: "project", description: "beta and gamma", body: "first body" },
} as const;
const SECOND = {
  from: ["delta", "epsilon"],
  into: { slug: "delta-epsilon", type: "project", description: "delta and epsilon", body: "second body" },
} as const;
const RETIRE = { slug: "alpha", reason: "shipped" };
const NOTES = ["alpha", "beta", "gamma", "delta", "epsilon"].map((slug) => compactNote(slug));

const TWO_MERGES: MemoryCompactionPlan = { retire: [RETIRE], merge: [FIRST, SECOND] };
const TRUNCATED_REASON = "the reply stopped at the model's output limit";

/** Dry-run harness over five candidates, for cases about the preview. */
function harness(options: Parameters<typeof makeCompactProjectHarness>[0] = {}) {
  return makeCompactProjectHarness({ candidates: NOTES, projectNotes: NOTES, plan: TWO_MERGES, ...options });
}

describe("compactProjectMemory — select then merge", () => {
  withDepsRestore(_compactProjectDeps);

  test("AC-5: one retire and one merge make a select dispatch then a merge dispatch with the sources in from order", async () => {
    const h = makeCompactProjectHarness({ plan: { retire: [RETIRE], merge: [FIRST] } });

    await compactProjectMemory(h.input);

    expect(h.calls.dispatch.map((d) => d.op)).toEqual([memoryCompactOp, memoryCompactMergeOp]);
    const target = FIRST.into;
    expect(h.calls.dispatch[1]?.input).toMatchObject({
      sources: [COMPACT_CANDIDATES[1], COMPACT_CANDIDATES[2]],
      into: { slug: target.slug, type: target.type, description: target.description },
    });
  });

  test("AC-6: a truncated select reply answers truncated and makes no merge dispatch", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "truncated" } });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "truncated" });
    expect(h.calls.dispatch).toHaveLength(1);
  });

  test("AC-7: an unparseable select reply answers unparseable", async () => {
    const h = makeCompactProjectHarness({ selectReply: { kind: "unparseable" } });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "unparseable" });
  });

  test("AC-8: a selection naming nothing answers nothing-to-compact with no merge dispatch", async () => {
    const h = makeCompactProjectHarness({ plan: { retire: [], merge: [] } });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "nothing-to-compact", fill: 0.5 });
    expect(h.calls.dispatch).toHaveLength(1);
  });

  test("AC-9: a retire of a non-candidate answers invalid naming the slug, with no merge dispatch", async () => {
    const h = makeCompactProjectHarness({ plan: { retire: [{ slug: "ghost", reason: "x" }], merge: [FIRST] } });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome.kind).toBe("invalid");
    expect(JSON.stringify(outcome)).toContain("ghost");
    expect(h.calls.dispatch).toHaveLength(1);
  });

  test("AC-10: a truncated first merge is dropped, the second still runs, and the plan holds only the second", async () => {
    const h = harness({ dryRun: true, mergeReplies: [{ kind: "truncated" }] });

    const outcome = await compactProjectMemory(h.input);

    expect(h.calls.dispatch).toHaveLength(3);
    expect(outcome).toMatchObject({
      kind: "dry-run",
      preview: {
        dropped: [{ from: FIRST.from, into: FIRST.into.slug, reason: TRUNCATED_REASON }],
        plan: { retire: [RETIRE], merge: [SECOND] },
      },
    });
  });

  test("AC-11: an unparseable merge reply is dropped as an empty reply", async () => {
    const h = harness({ dryRun: true, mergeReplies: [{ kind: "unparseable" }] });

    expect(await compactProjectMemory(h.input)).toMatchObject({
      preview: { dropped: [{ reason: "the reply was empty" }] },
    });
  });

  test("AC-15: an empty first merge is dropped as empty and the second merge is still written", async () => {
    const h = harness({ dryRun: true, mergeReplies: [{ kind: "unparseable" }] });

    const outcome = await compactProjectMemory(h.input);

    expect(h.calls.dispatch).toHaveLength(3);
    expect(outcome).toMatchObject({
      kind: "dry-run",
      preview: {
        dropped: [{ from: FIRST.from, into: FIRST.into.slug, reason: "the reply was empty" }],
        plan: { merge: [SECOND] },
      },
    });
  });

  test.each([
    ["literal JSON", `{"body":"${"x".repeat(8200)}"}`],
    ["prose-wrapped", `Here is the note:\n${"x".repeat(8200)}`],
  ])("AC-17: an over-cap %s body is dropped with the byte-cap reason", async (_name, value) => {
    const h = harness({ dryRun: true, mergeReplies: [{ kind: "reply", value }] });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome).toMatchObject({
      kind: "dry-run",
      preview: {
        dropped: [
          {
            from: FIRST.from,
            into: FIRST.into.slug,
            reason: `rejected: merge target "${FIRST.into.slug}": body must be at most 8192 bytes`,
          },
        ],
      },
    });
  });

  test("AC-12: a throwing merge is dropped as failed: boom and the next merge is still dispatched", async () => {
    const h = harness({ dryRun: true, mergeReplies: [new Error("boom")] });

    const outcome = await compactProjectMemory(h.input);

    expect(h.calls.dispatch).toHaveLength(3);
    expect(outcome).toMatchObject({ preview: { dropped: [{ into: FIRST.into.slug, reason: "failed: boom" }] } });
  });

  test("AC-13: a body over the byte cap is dropped as rejected, and the other merge and the retire stay", async () => {
    const h = harness({ dryRun: true, mergeReplies: [{ kind: "reply", value: "x".repeat(8193) }] });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome).toMatchObject({
      kind: "dry-run",
      preview: { dropped: [{ into: FIRST.into.slug }], plan: { retire: [RETIRE], merge: [SECOND] } },
    });
    if (outcome.kind !== "dry-run") throw new Error("expected a dry run");
    expect(outcome.preview.dropped[0]?.reason.startsWith("rejected: ")).toBe(true);
  });

  test("AC-14: no retire and one truncated merge answers merges-failed and never applies", async () => {
    const h = makeCompactProjectHarness({
      plan: { retire: [], merge: [FIRST] },
      mergeReplies: [{ kind: "truncated" }],
    });

    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "merges-failed",
      dropped: [{ from: FIRST.from, into: FIRST.into.slug, reason: TRUNCATED_REASON }],
    });
    expect(h.calls.apply).toEqual([]);
  });

  test("AC-15: a compaction that drops nothing previews dropped as []", async () => {
    const h = makeCompactProjectHarness({ dryRun: true });

    expect(await compactProjectMemory(h.input)).toMatchObject({ preview: { dropped: [] } });
  });

  test("AC-16: every merge dispatch carries the model the select dispatch received", async () => {
    const model = { agent: "native", model: "openrouter/x" } as const;
    const h = harness({ model });

    await compactProjectMemory(h.input);

    expect(h.calls.dispatch).toHaveLength(3);
    for (const d of h.calls.dispatch) expect(d.input).toMatchObject({ model });
  });

  test("AC-17: a confirmed compaction with a dropped merge applies the retires and the written merges only", async () => {
    const h = harness({ mergeReplies: [{ kind: "truncated" }, { kind: "reply", value: "written body" }] });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toHaveLength(1);
    expect(h.calls.apply[0]?.plan).toEqual({
      retire: [RETIRE],
      merge: [{ from: SECOND.from, into: { ...SECOND.into, body: "written body" } }],
    });
  });

  test("AC-18: one context is built and closed once, after the last merge and before confirm and apply", async () => {
    const h = harness();
    const order = h.calls.order;
    const base = h.input.confirm;
    const input = {
      ...h.input,
      confirm: async (preview: Parameters<typeof base>[0]) => {
        order.push("confirm");
        return base(preview);
      },
    };

    await compactProjectMemory(input);

    expect(h.calls.buildCallContext).toHaveLength(1);
    expect(order).toEqual(["dispatch", "dispatch", "dispatch", "close", "confirm", "apply"]);
    expect(h.calls.apply).toHaveLength(1);
  });

  test("AC-19: a throwing second merge still closes once", async () => {
    const h = harness({ mergeReplies: [undefined, new Error("boom")] });

    await compactProjectMemory(h.input);

    expect(h.calls.closes).toBe(1);
  });

  test("AC-20: a throwing select rejects with that error and closes once", async () => {
    const h = harness({ dispatchThrows: new Error("select blew up") });

    await expect(compactProjectMemory(h.input)).rejects.toThrow("select blew up");
    expect(h.calls.closes).toBe(1);
  });

  test("AC-21: a truncated select closes once", async () => {
    const h = harness({ selectReply: { kind: "truncated" } });

    await compactProjectMemory(h.input);

    expect(h.calls.closes).toBe(1);
  });

  test("AC-22: a selection failing skeleton validation closes once", async () => {
    const h = harness({ plan: { retire: [{ slug: "ghost", reason: "x" }], merge: [] } });

    expect((await compactProjectMemory(h.input)).kind).toBe("invalid");
    expect(h.calls.closes).toBe(1);
  });

  test("AC-23: a selection naming nothing closes once", async () => {
    const h = harness({ plan: { retire: [], merge: [] } });

    expect((await compactProjectMemory(h.input)).kind).toBe("nothing-to-compact");
    expect(h.calls.closes).toBe(1);
  });
});

describe("partitionSelectedMerges", () => {
  const sound = {
    from: ["beta", "gamma"],
    into: { slug: "beta-gamma", type: "project", description: "b and g" },
  } as const;
  const tooLong = {
    from: ["alpha", "beta"],
    into: { slug: "alpha-beta", type: "project", description: "x".repeat(201) },
  } as const;

  test("keeps a merge that passes its own check and drops one that does not, with its reasons", () => {
    const { kept, dropped, ownReasons } = partitionSelectedMerges([sound, tooLong], COMPACT_CANDIDATES, new Set());

    expect(kept).toEqual([sound]);
    expect(dropped).toEqual([
      {
        from: ["alpha", "beta"],
        into: "alpha-beta",
        reason: 'rejected: merge target "alpha-beta": description must be at most 200 characters',
      },
    ]);
    expect([...ownReasons]).toEqual(['merge target "alpha-beta": description must be at most 200 characters']);
  });

  test("judges each merge alone, so two merges sharing a source both pass here", () => {
    const other = {
      from: ["gamma", "alpha"],
      into: { slug: "gamma-alpha", type: "project", description: "g and a" },
    } as const;

    const { kept, dropped } = partitionSelectedMerges([sound, other], COMPACT_CANDIDATES, new Set());

    expect(kept).toEqual([sound, other]);
    expect(dropped).toEqual([]);
  });
});

describe("dropped merges across both stages", () => {
  withDepsRestore(_compactProjectDeps);

  test("lists the merges dropped by their own check before the merges dropped by their merge call", async () => {
    const candidates = [...COMPACT_CANDIDATES, compactNote("delta"), compactNote("epsilon")];
    const plan: MemoryCompactionPlan = {
      retire: [{ slug: "alpha", reason: "shipped" }],
      merge: [
        { from: ["beta", "gamma"], into: { slug: "beta-gamma", type: "project", description: "b and g", body: "x" } },
        {
          from: ["delta", "epsilon"],
          into: { slug: "delta-epsilon", type: "project", description: "d".repeat(201), body: "y" },
        },
      ],
    };
    const h = makeCompactProjectHarness({
      candidates,
      projectNotes: candidates,
      plan,
      dryRun: true,
      mergeReplies: [{ kind: "truncated" }],
    });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome.kind).toBe("dry-run");
    if (outcome.kind !== "dry-run") return;
    expect(outcome.preview.dropped.map((drop) => drop.into)).toEqual(["delta-epsilon", "beta-gamma"]);
    expect(outcome.preview.plan.retire).toEqual(plan.retire);
    expect(outcome.preview.plan.merge).toEqual([]);
  });
});
