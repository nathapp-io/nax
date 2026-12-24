/**
 * compact-project.test.ts — the deterministic half of one compaction: what it
 * refuses before spending a model call, what it reads, what it validates, and
 * what it writes only once a person says yes.
 *
 * Covers AC-1..AC-5 and AC-9..AC-18. The dispatch itself (what the op is given)
 * and the fill read back after an apply are `test/integration/memory/compact-
 * project.test.ts`'s.
 *
 * Every case runs the real orchestration over the harness in
 * `test/helpers/compact-project.ts`: a host double for the mirror, and three
 * recorded seams for the facts, the call context and the model call. No case
 * makes a billed call, and none needs a runtime booted.
 */

import { describe, expect, test } from "bun:test";
import type { MemoryCompactionPlan } from "@nathapp/nax-agent/internal";
import {
  COMPACT_CANDIDATES,
  COMPACT_CONFIG,
  COMPACT_PENDING_NOTE,
  COMPACT_PLAN,
  COMPACT_PREVIEW,
  COMPACT_REPO_ROOT,
  COMPACT_RESULT,
  COMPACT_REUSE_PLAN,
  compactNote,
  makeCompactProjectHarness,
  makeNaxConfig,
  withDepsRestore,
  withTempDir,
} from "@test/helpers";
import type { NaxConfig } from "@/config";
import { _compactProjectDeps, compactProjectMemory } from "@/memory";

/** A plan whose only merge targets an existing note that is not one of its sources. */
const COLLIDING_PLAN: MemoryCompactionPlan = {
  retire: [],
  merge: [
    {
      from: ["beta"],
      into: { slug: "delta", type: "project", description: "takes a taken slug", body: "collided body" },
    },
  ],
};

/** A plan that retires and merges nothing: the planner found no overlap or stale note. */
const EMPTY_PLAN: MemoryCompactionPlan = { retire: [], merge: [] };

/** The two reasons that merge is refused with, in the order the validator reports them. */
const COLLISION_REASONS = [
  'merge into "delta": a merge needs at least 2 sources, it lists 1',
  'merge target "delta": the slug already exists and is not one of the merge\'s own sources',
];

/** A description one character over the cap the validator holds a merge target to. */
const LONG_DESCRIPTION = "d".repeat(201);

/** A plan whose one retire and first merge are sound, and whose second merge's description is too long. */
const ONE_LONG_DESCRIPTION_PLAN: MemoryCompactionPlan = {
  retire: [{ slug: "alpha", reason: "shipped" }],
  merge: [
    {
      from: ["beta", "gamma"],
      into: { slug: "beta-gamma", type: "project", description: "beta and gamma, together", body: "merged body" },
    },
    {
      from: ["epsilon", "zeta"],
      into: { slug: "epsilon-zeta", type: "project", description: LONG_DESCRIPTION, body: "never written" },
    },
  ],
};

/** A plan that retires a slug no candidate holds: a fault of the plan, not of one merge. */
const UNKNOWN_RETIRE_PLAN: MemoryCompactionPlan = {
  retire: [{ slug: "omega", reason: "not a candidate" }],
  merge: [],
};

describe("compactProjectMemory", () => {
  withDepsRestore(_compactProjectDeps);

  // AC-1
  test("answers unsupported, without a model call, when the host has no compactionCandidates", async () => {
    const h = makeCompactProjectHarness({ capabilities: false });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "unsupported" });
    expect(h.calls.dispatch).toEqual([]);
  });

  // AC-2
  test("answers unsupported, without a model call, when the host writes proposals", async () => {
    const h = makeCompactProjectHarness({ writeMode: "proposal" });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "unsupported" });
    expect(h.calls.dispatch).toEqual([]);
  });

  // AC-3
  test("answers nothing-to-compact with the fill, and reads no facts, when no note is a candidate", async () => {
    const h = makeCompactProjectHarness({ candidates: [] });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "nothing-to-compact", fill: 0.5 });
    expect(h.calls.dispatch).toEqual([]);
    expect(h.calls.readFacts).toEqual([]);
  });

  // AC-4
  test("reads the repository facts once, for the repository root", async () => {
    const h = makeCompactProjectHarness();

    await compactProjectMemory(h.input);

    expect(h.calls.readFacts).toEqual([COMPACT_REPO_ROOT]);
  });

  // AC-5
  test("builds the call context once, from the loaded config and the repository root", async () => {
    const h = makeCompactProjectHarness();

    await compactProjectMemory(h.input);

    expect(h.calls.buildCallContext).toEqual([{ config: COMPACT_CONFIG, repoRoot: COMPACT_REPO_ROOT }]);
  });

  // AC-9
  test("closes the runtime once, after the select and merge calls resolve", async () => {
    const h = makeCompactProjectHarness();

    await compactProjectMemory(h.input);

    expect(h.calls.closes).toBe(1);
    expect(h.calls.order).toEqual(["dispatch", "dispatch", "close", "apply"]);
  });

  // AC-10
  test("closes the runtime and rejects with the thrown error when the op throws", async () => {
    const h = makeCompactProjectHarness({ dispatchThrows: new Error("the model refused the call") });

    await expect(compactProjectMemory(h.input)).rejects.toThrow("the model refused the call");
    expect(h.calls.closes).toBe(1);
  });

  // AC-11
  test("answers unparseable, and touches neither confirm nor the host, when the reply is not a plan", async () => {
    const h = makeCompactProjectHarness({ plan: null });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "unparseable" });
    expect(h.calls.confirm).toEqual([]);
    expect(h.calls.apply).toEqual([]);
  });

  // AC-12, revised by #3152: a merge that fails its own check is dropped, not the plan.
  test("answers merges-failed with every reason, and does not confirm, when the only merge targets a taken slug", async () => {
    const h = makeCompactProjectHarness({
      candidates: COMPACT_CANDIDATES,
      projectNotes: [...COMPACT_CANDIDATES, COMPACT_PENDING_NOTE],
      plan: COLLIDING_PLAN,
    });

    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "merges-failed",
      dropped: [{ from: ["beta"], into: "delta", reason: `rejected: ${COLLISION_REASONS.join("; ")}` }],
    });
    expect(h.calls.dispatch.map((call) => call.op.name)).toEqual(["memory-compact"]);
    expect(h.calls.confirm).toEqual([]);
    expect(h.calls.apply).toEqual([]);
  });

  // #3152: one merge group with a too-long description no longer sinks the retires and the other merges.
  test("drops a selected merge whose description is too long, writes no body for it, and keeps the rest", async () => {
    const candidates = [...COMPACT_CANDIDATES, compactNote("epsilon"), compactNote("zeta")];
    const h = makeCompactProjectHarness({
      candidates,
      projectNotes: candidates,
      plan: ONE_LONG_DESCRIPTION_PLAN,
      dryRun: true,
    });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome.kind).toBe("dry-run");
    if (outcome.kind !== "dry-run") return;
    expect(outcome.preview.plan.retire).toEqual(ONE_LONG_DESCRIPTION_PLAN.retire);
    expect(outcome.preview.plan.merge.map((merge) => merge.into.slug)).toEqual(["beta-gamma"]);
    expect(outcome.preview.dropped).toEqual([
      {
        from: ["epsilon", "zeta"],
        into: "epsilon-zeta",
        reason: 'rejected: merge target "epsilon-zeta": description must be at most 200 characters',
      },
    ]);
    expect(h.calls.dispatch.map((call) => call.op.name)).toEqual(["memory-compact", "memory-compact-merge"]);
  });

  // Review of #3152: dropping a merge first must not hide its clash with a retire.
  test("answers invalid with every reason when a dropped merge's source is also retired", async () => {
    const plan: MemoryCompactionPlan = {
      retire: [{ slug: "alpha", reason: "shipped" }],
      merge: [
        {
          from: ["alpha", "beta"],
          into: { slug: "alpha-beta", type: "project", description: LONG_DESCRIPTION, body: "never written" },
        },
      ],
    };
    const h = makeCompactProjectHarness({ plan });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome.kind).toBe("invalid");
    if (outcome.kind !== "invalid") return;
    expect(outcome.reasons.some((reason) => reason.includes("description must be at most 200 characters"))).toBe(true);
    expect(outcome.reasons.some((reason) => reason.includes('"alpha"'))).toBe(true);
    expect(h.calls.dispatch.map((call) => call.op.name)).toEqual(["memory-compact"]);
  });

  // A clash between two merges that each pass alone is the plan's fault, not either merge's.
  test("answers invalid when two merges share a source", async () => {
    const plan: MemoryCompactionPlan = {
      retire: [],
      merge: [
        { from: ["alpha", "beta"], into: { slug: "ab", type: "project", description: "a and b", body: "x" } },
        { from: ["beta", "gamma"], into: { slug: "bg", type: "project", description: "b and g", body: "y" } },
      ],
    };
    const h = makeCompactProjectHarness({ plan });

    expect((await compactProjectMemory(h.input)).kind).toBe("invalid");
    expect(h.calls.dispatch.map((call) => call.op.name)).toEqual(["memory-compact"]);
  });

  // A fault of the plan itself, not of one merge group, still refuses the whole plan.
  test("answers invalid when the plan retires a slug that is not a candidate", async () => {
    const h = makeCompactProjectHarness({ plan: UNKNOWN_RETIRE_PLAN });

    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "invalid",
      reasons: ['retire "omega": it is not a compaction candidate'],
    });
    expect(h.calls.confirm).toEqual([]);
  });

  // #3091: the planner's own answer that nothing overlaps or is stale is not a rejected plan.
  test("answers nothing-to-compact with the fill, and does not confirm, when the plan retires and merges nothing", async () => {
    const h = makeCompactProjectHarness({ plan: EMPTY_PLAN });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "nothing-to-compact", fill: 0.5 });
    expect(h.calls.confirm).toEqual([]);
    expect(h.calls.apply).toEqual([]);
  });

  test("answers nothing-to-compact, not dry-run, when a dry run's plan retires and merges nothing", async () => {
    const h = makeCompactProjectHarness({ plan: EMPTY_PLAN, dryRun: true });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "nothing-to-compact", fill: 0.5 });
    expect(h.calls.confirm).toEqual([]);
    expect(h.calls.apply).toEqual([]);
  });

  // AC-13
  test("answers dry-run with the preview, and touches neither confirm nor the host", async () => {
    const h = makeCompactProjectHarness({ dryRun: true });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "dry-run", preview: COMPACT_PREVIEW });
    expect(h.calls.confirm).toEqual([]);
    expect(h.calls.apply).toEqual([]);
  });

  // AC-14
  test("answers declined with the preview, and does not apply, when the person says no", async () => {
    const h = makeCompactProjectHarness({ confirmAnswer: false });

    expect(await compactProjectMemory(h.input)).toEqual({ kind: "declined", preview: COMPACT_PREVIEW });
    expect(h.calls.confirm).toEqual([COMPACT_PREVIEW]);
    expect(h.calls.apply).toEqual([]);
  });

  // AC-15
  test("counts notesAfter as notesBefore less the retired and merged-away notes plus the merged note", async () => {
    const h = makeCompactProjectHarness({ dryRun: true });

    const outcome = await compactProjectMemory(h.input);

    // Three notes: "alpha" retired, "beta" and "gamma" merged away, "beta-gamma" written.
    expect(outcome).toMatchObject({ preview: { notesBefore: 3, notesAfter: 1 } });
  });

  // AC-15
  test("counts a merge target that reuses its own source slug once, not twice", async () => {
    const h = makeCompactProjectHarness({ dryRun: true, plan: COMPACT_REUSE_PLAN });

    const outcome = await compactProjectMemory(h.input);

    // "gamma" is retired and rewritten under its own slug: the note stays, so only "beta" is lost.
    expect(outcome).toMatchObject({ preview: { notesBefore: 3, notesAfter: 2 } });
  });

  // AC-16
  test("applies once with the plan and the fill measured before it", async () => {
    const h = makeCompactProjectHarness();

    expect(await compactProjectMemory(h.input)).toEqual({
      kind: "applied",
      preview: COMPACT_PREVIEW,
      result: COMPACT_RESULT,
      fillAfter: 0.5,
    });
    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "balanced", fillBefore: 0.5 },
    ]);
  });

  // AC-17
  test("hands the apply the object form of the configured model as <agent>/<model>", async () => {
    const h = makeCompactProjectHarness({
      config: makeNaxConfig({
        memory: { indexBytes: 1000, compact: { model: { agent: "native", model: "openai/gpt-5" } } },
      }),
    });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "native/openai/gpt-5", fillBefore: 0.5 },
    ]);
  });

  // AC-18
  test("hands the apply the tier the config names, as written", async () => {
    const h = makeCompactProjectHarness({
      config: makeNaxConfig({ memory: { indexBytes: 1000, compact: { threshold: 0.65, model: "balanced" } } }),
    });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "balanced", fillBefore: 0.5 },
    ]);
  });

  // The default seam: the runtime comes from the config this call was handed, not from the disk.
  test("builds its CallContext around the config it was given, and closes the runtime it made", async () => {
    await withTempDir(async (repoRoot) => {
      const { ctx, close } = _compactProjectDeps.buildCallContext(COMPACT_CONFIG, repoRoot);
      try {
        expect(ctx.runtime.configLoader.current()).toBe(COMPACT_CONFIG);
        expect(ctx.packageDir).toBe(repoRoot);
        expect(ctx.agentName).toBe(ctx.runtime.agentManager.getDefault());
      } finally {
        await close();
      }
    });
  });
});

// ─── US-002: the model override ──────────────────────────────────────────────

/** The config every override case starts from: a compaction model the override must displace. */
function configuredModelConfig(): NaxConfig {
  return makeNaxConfig({ memory: { indexBytes: 1000, compact: { threshold: 0.65, model: "powerful" } } });
}

/** The model one dispatch was given, or `undefined` when the case dispatched nothing. */
function dispatchedModel(h: ReturnType<typeof makeCompactProjectHarness>): unknown {
  const [{ input } = { input: undefined }] = h.calls.dispatch;
  return (input as { model?: unknown } | undefined)?.model;
}

describe("compactProjectMemory — the model override (US-002)", () => {
  withDepsRestore(_compactProjectDeps);

  // AC-8
  test("AC-8: hands the op the override, not memory.compact.model", async () => {
    const h = makeCompactProjectHarness({ config: configuredModelConfig(), model: { agent: "claude", model: "opus" } });

    await compactProjectMemory(h.input);

    expect(dispatchedModel(h)).toEqual({ agent: "claude", model: "opus" });
  });

  // AC-9
  test("AC-9: records the override in the archive as <agent>/<model>", async () => {
    const h = makeCompactProjectHarness({ config: configuredModelConfig(), model: { agent: "claude", model: "opus" } });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "claude/opus", fillBefore: 0.5 },
    ]);
  });

  // AC-10
  test("AC-10: without an override the op is handed memory.compact.model", async () => {
    const h = makeCompactProjectHarness({ config: configuredModelConfig() });

    await compactProjectMemory(h.input);

    expect(dispatchedModel(h)).toBe("powerful");
  });

  // AC-11
  test("AC-11: without an override the archive records modelString(memory.compact.model)", async () => {
    const h = makeCompactProjectHarness({ config: configuredModelConfig() });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "powerful", fillBefore: 0.5 },
    ]);
  });

  // US-003 AC-21
  test("AC-21 (US-003): an override naming a tier is handed the op as the explicit tier selector", async () => {
    const h = makeCompactProjectHarness({
      config: configuredModelConfig(),
      model: { agent: "claude", model: "powerful" },
    });

    await compactProjectMemory(h.input);

    expect(dispatchedModel(h)).toEqual({ agent: "claude", tier: "powerful" });
  });
});

describe("compactProjectMemory — explicit tier selector (US-001)", () => {
  withDepsRestore(_compactProjectDeps);

  test("records the effort of a tier override in the archive", async () => {
    const h = makeCompactProjectHarness({
      config: makeNaxConfig(),
      model: { agent: "claude", model: "powerful[high]" },
    });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toMatchObject([{ model: "claude/powerful[high]" }]);
  });

  test("AC-22: records memory.compact.model { agent, tier } as <agent>/<tier>", async () => {
    const config = makeNaxConfig({
      memory: { indexBytes: 1000, compact: { threshold: 0.65, model: { agent: "native", tier: "balanced" } } },
    });
    const h = makeCompactProjectHarness({ config });

    await compactProjectMemory(h.input);

    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "native/balanced", fillBefore: 0.5 },
    ]);
  });
});
