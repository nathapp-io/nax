/**
 * compact-project.test.ts — what one compaction puts on the wire, and what it
 * reports once the mirror has taken the plan.
 *
 * Covers AC-6, AC-7, AC-8 and AC-19: the op is `memoryCompactOp` and it is
 * dispatched exactly once; the input carries the candidate notes, the repository
 * facts, the fill the index shows and the threshold as a percentage; and the
 * applied outcome's `fillAfter` is the index re-rendered after the apply rather
 * than a projection of the one before it.
 *
 * The op is stubbed through `_compactProjectDeps.callOp`, so the call itself is
 * recorded while the op it receives is the real one — no case makes a billed
 * model call. The rest of the flow is the harness's host double and its two
 * recorded seams.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryStore } from "@nathapp/nax-agent";
import { mirrorCoordinationDir } from "@nathapp/nax-agent/internal";
import {
  assertDefined,
  COMPACT_CANDIDATES,
  COMPACT_FACTS,
  COMPACT_INDEX_AFTER,
  COMPACT_PLAN,
  COMPACT_PREVIEW,
  COMPACT_RESULT,
  cleanupTempDir,
  compactNote,
  makeCompactProjectHarness,
  makeLogger,
  makeMockAgentManager,
  makeNaxConfig,
  makeTempDir,
  makeTestRuntime,
  withDepsRestore,
} from "@test/helpers";
import { _compactProjectDeps, compactProjectMemory, createMemoryHost } from "@/memory";
import { memoryCompactOp } from "@/operations";
import type { NaxRuntime } from "@/runtime";

describe("compactProjectMemory dispatch", () => {
  withDepsRestore(_compactProjectDeps);

  // AC-6
  test("dispatches memoryCompactOp first, with the candidates as notes and the configured model", async () => {
    const h = makeCompactProjectHarness({
      config: makeNaxConfig({ memory: { compact: { model: "powerful" } } }),
    });

    await compactProjectMemory(h.input);

    expect(h.calls.dispatch).toHaveLength(2);
    expect(h.calls.dispatch[0]?.op).toBe(memoryCompactOp);
    expect(h.calls.dispatch[0]?.input).toMatchObject({ notes: COMPACT_CANDIDATES, model: "powerful" });
  });

  // AC-7
  test("carries the repository facts into the dispatch", async () => {
    const h = makeCompactProjectHarness();

    await compactProjectMemory(h.input);

    expect(h.calls.dispatch[0]?.input).toMatchObject({
      features: COMPACT_FACTS.features,
      branches: COMPACT_FACTS.branches,
      commits: COMPACT_FACTS.commits,
    });
  });

  // AC-8
  test("carries the fill the index renders and the rounded threshold target", async () => {
    const h = makeCompactProjectHarness();

    await compactProjectMemory(h.input);

    // A 500-byte index under the config's 1000-byte cap, and a 0.65 threshold.
    expect(h.calls.dispatch[0]?.input).toMatchObject({ fillPercent: 50, targetPercent: 65 });
  });

  test("keeps the committed result when the post-apply render fails", async () => {
    const h = makeCompactProjectHarness();
    const host = {
      ...h.host,
      renderIndex: async () => {
        if (h.calls.apply.length) throw new Error("index unavailable");
        return h.host.renderIndex();
      },
    };
    expect(await compactProjectMemory({ ...h.input, host })).toMatchObject({
      kind: "applied",
      result: COMPACT_RESULT,
      fillAfter: null,
    });
  });

  test("retiring a shadow reveals the repository copy in the visible count", async () => {
    const h = makeCompactProjectHarness({ dryRun: true });
    const host = { ...h.host, repositorySlugs: async () => new Set(["alpha"]) };
    expect(await compactProjectMemory({ ...h.input, host })).toMatchObject({
      preview: { notesBefore: 3, notesAfter: 2 },
    });
  });

  // AC-19
  test("answers applied with the result and the fill the index shows after the apply", async () => {
    const h = makeCompactProjectHarness({ indexAfterApply: COMPACT_INDEX_AFTER });

    const outcome = await compactProjectMemory(h.input);

    expect(outcome).toEqual({
      kind: "applied",
      preview: COMPACT_PREVIEW,
      result: COMPACT_RESULT,
      fillAfter: 0.02,
    });
    // One render before the apply, one after: the second is where fillAfter comes from.
    expect(h.calls.renders).toBe(2);
    expect(h.calls.apply).toEqual([
      { expectedCandidates: COMPACT_CANDIDATES, plan: COMPACT_PLAN, model: "balanced", fillBefore: 0.5 },
    ]);
  });
});

describe("compactProjectMemory over a local host and the real callOp", () => {
  withDepsRestore(_compactProjectDeps);
  let globalDir: string;
  let repoRoot: string;
  let savedGlobalEnv: string | undefined;
  let runtime: NaxRuntime | undefined;

  beforeEach(() => {
    globalDir = makeTempDir("nax-compact-trunc-global-");
    repoRoot = makeTempDir("nax-compact-trunc-repo-");
    savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  });

  afterEach(async () => {
    await runtime?.close();
    if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
    cleanupTempDir(globalDir);
    cleanupTempDir(repoRoot);
  });

  // AC-24
  test("a native select result with stopReason length answers truncated and leaves the mirror unchanged", async () => {
    const config = makeNaxConfig();
    const host = await createMemoryHost({ config, repoRoot, source: "nax-chat", logger: makeLogger() });
    assertDefined(host, "the memory host");
    const store = createMemoryStore({
      projectDir: host.dirs.projectDir,
      coordinationDir: mirrorCoordinationDir(host.dirs.projectDir),
      userDir: host.dirs.userDir,
      logger: makeLogger(),
    });
    await store.writeNote(compactNote("alpha"));
    await store.writeNote(compactNote("beta"));
    const before = (await host.notes("project")).map((note) => note.slug).sort();

    // A syntactically complete selection, cut at the output limit: only the stop reason says so.
    const output = JSON.stringify({ retire: [{ slug: "alpha", reason: "x" }], merge: [] });
    const agentManager = makeMockAgentManager({
      completeAsWithFallbackFn: async () => ({
        result: {
          output,
          tokenUsage: { inputTokens: 0, outputTokens: 0 },
          estimatedCostUsd: 0,
          stopReason: "length",
        },
        fallbacks: [],
        dispatchesCompleted: 1,
      }),
    });
    const rt = makeTestRuntime({ agentManager });
    runtime = rt;
    _compactProjectDeps.readFacts = async () => COMPACT_FACTS;
    _compactProjectDeps.buildCallContext = () => ({
      ctx: { runtime: rt, packageView: rt.packages.repo(), packageDir: repoRoot, agentName: "claude" },
      close: async () => {},
    });

    const outcome = await compactProjectMemory({
      config,
      repoRoot,
      host,
      dryRun: false,
      confirm: async () => true,
    });

    expect(outcome).toEqual({ kind: "truncated" });
    expect((await host.notes("project")).map((note) => note.slug).sort()).toEqual(before);
  });

  // US-002 AC-16
  test("a dry run over plain-text select lines retires the listed note and reports the skipped line", async () => {
    const config = makeNaxConfig();
    const host = await createMemoryHost({ config, repoRoot, source: "nax-chat", logger: makeLogger() });
    assertDefined(host, "the memory host");
    const store = createMemoryStore({
      projectDir: host.dirs.projectDir,
      coordinationDir: mirrorCoordinationDir(host.dirs.projectDir),
      userDir: host.dirs.userDir,
      logger: makeLogger(),
    });
    await store.writeNote(compactNote("alpha"));
    await store.writeNote(compactNote("beta"));

    const agentManager = makeMockAgentManager({
      completeAsWithFallbackFn: async () => ({
        result: {
          output: "RETIRE alpha | shipped\nRETIRE not-a-note | x",
          tokenUsage: { inputTokens: 0, outputTokens: 0 },
          estimatedCostUsd: 0,
        },
        fallbacks: [],
        dispatchesCompleted: 1,
      }),
    });
    const rt = makeTestRuntime({ agentManager });
    runtime = rt;
    _compactProjectDeps.readFacts = async () => COMPACT_FACTS;
    _compactProjectDeps.buildCallContext = () => ({
      ctx: { runtime: rt, packageView: rt.packages.repo(), packageDir: repoRoot, agentName: "claude" },
      close: async () => {},
    });

    const outcome = await compactProjectMemory({ config, repoRoot, host, dryRun: true, confirm: async () => true });

    if (outcome.kind !== "dry-run") throw new Error(`expected dry-run, got ${outcome.kind}`);
    expect(outcome.preview.plan.retire.map((r) => r.slug)).toEqual(["alpha"]);
    expect(outcome.preview.plan.merge).toEqual([]);
    expect(outcome.preview.skipped).toHaveLength(1);
    expect(outcome.preview.skipped?.[0]?.line).toBe(2);
  });
});
