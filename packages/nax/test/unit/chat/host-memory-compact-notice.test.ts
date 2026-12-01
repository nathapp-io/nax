/**
 * host-memory-compact-notice.test.ts — the one line a parent chat's memory results carry.
 *
 * The notice is a wrapper, not a tool: `wrap(provider)` hands back the same `nax-memory`
 * provider with each tool's `run` followed by "is there something this conversation still has
 * to hear?". Every case therefore drives the **real** memory tools over a fake host — the JSON
 * a tool answers with is the tool's own — and asserts what came back: the content plus the
 * notice, unchanged content, and how many times the wrapper asked the host for its index.
 *
 * Three numbers are deliberate. The index is 846 bytes under a 1000-byte cap, so the fill is
 * 0.846 and the line must read 85% — 0.846 is what proves the percent is rounded rather than
 * floored. There are 115 project notes, which is the count the nearly line names (and AC-19
 * repeats with three, so the count is read rather than assumed). And the config's `name`
 * differs from the repository root's basename, so `<project>` proves `getProjectKey` was
 * consulted rather than a path's last segment.
 *
 * The announced levels are conversation state, so each case reads as a short story about one
 * conversation: a call, an index that moved, another call. The two exits from that state are
 * driven the way a chat drives them — `sessionChanged` for a new conversation, and a real
 * `compactMemory` for an applied compaction.
 */
import { describe, expect, test } from "bun:test";
import type {
  MemoryHit,
  MemoryNote,
  MemorySaveResult,
  ProviderTool,
  RenderedMemoryIndex,
  ToolProvider,
  ToolResult,
  ToolRunContext,
} from "@nathapp/nax-agent";
import {
  assertDefined,
  compactNote,
  type MockLogger,
  makeFakeMemoryHost,
  makeLogger,
  makeNaxConfig,
  waitForAsyncCondition,
  withDepsRestore,
} from "@test/helpers";
import { _hostMemoryCompactDeps, createHostMemoryCompact, type HostMemoryCompact } from "@/chat/host-memory-compact";
import { createMemoryToolProvider, type MemoryCompactOutcome, type MemoryHost, memoryIndexFill } from "@/memory";
import { buildMemoryFullNotice } from "@/prompts";

/** The config every case runs under: a project name that is not the repository's basename. */
const CONFIG = makeNaxConfig({ name: "nax-notice-test", memory: { indexBytes: 1000 } });

/** A repository root whose basename is *not* the project key, so the line proves `getProjectKey`. */
const REPO_ROOT = "/repo/some-other-basename";

/** 846 bytes under a 1000-byte cap: a fill of 0.846, which the line must round to 85%. */
const INDEX_NEARLY: RenderedMemoryIndex = { text: "x".repeat(846), omitted: 0 };

/** The same index with 7 entries left out: past its cap, whatever the fill says. */
const INDEX_PAST_CAP: RenderedMemoryIndex = { text: "x".repeat(846), omitted: 7 };

/** 500 bytes under the cap: well under the 0.8 threshold, and nothing omitted. */
const INDEX_BELOW: RenderedMemoryIndex = { text: "x".repeat(500), omitted: 0 };

/** The 115 project notes the nearly line counts. */
const NOTES_115: readonly MemoryNote[] = Array.from({ length: 115 }, (_, index) => compactNote(`note-${index}`));

/** What the fake host answers a save with; the tool answers `JSON.stringify` of it. */
const SAVE_RESULT: MemorySaveResult = { slug: "note-a", status: "active", delivered: true };

/** The save's own content, which a notice is appended to rather than replacing. */
const SAVE_JSON = JSON.stringify(SAVE_RESULT);

/** The one hit a search answers with. */
const HITS: readonly MemoryHit[] = [
  {
    slug: "note-a",
    scope: "project",
    type: "project",
    description: "about note-a",
    status: "active",
    score: 1,
    snippet: "body of note-a",
  },
];

/** The search's own content: the JSON object the notice follows. */
const SEARCH_JSON = JSON.stringify({ hits: HITS });

/** A save's input, as the parent model would send it. */
const SAVE_INPUT = { slug: "note-a", type: "project", description: "about note-a", body: "body of note-a" };

/** What a compaction comes to in this file: applied, which is what clears the announced levels. */
const APPLIED: MemoryCompactOutcome = {
  kind: "applied",
  preview: { plan: { retire: [], merge: [] }, dropped: [], fillBefore: 0.85, notesBefore: 3, notesAfter: 3 },
  result: { id: "20261201T000000Z-aa11bb", retired: [], merged: [], notesBefore: 3, notesAfter: 3 },
  fillAfter: 0.85,
};

/** The invitation both levels close with, spelled here so the file pins its own text. */
const COMPACT_INVITATION =
  "Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.";

/** The nearly line this file's config, index and notes produce. */
const NEARLY_LINE = `[memory] project memory for nax-notice-test is 85% full (115 notes). ${COMPACT_INVITATION}`;

/** The past-cap line for the same index with 7 entries left out. */
const PAST_CAP_LINE = `[memory] project memory for nax-notice-test is past its cap: 7 notes are no longer listed in the index. ${COMPACT_INVITATION}`;

/** The run context a tool call carries: nothing in this file reads it. */
const CONTEXT: ToolRunContext = { root: "/repo", resolvedPaths: [], maxBytes: 1_000_000, maxFileBytes: 1_000_000 };

/** A provider tool that carries every optional field the wrapper must leave alone. */
const FIELDED_TOOL: ProviderTool = {
  localName: "compact",
  description: "A tool that declares the optional fields the wrapper must keep.",
  inputSchema: { type: "object", properties: {} },
  summaryFields: ["slug", "reason"],
  readOnly: true,
  cancelGraceMs: 25,
  run: async () => ({ content: "done" }),
};

interface HarnessOptions {
  /** What the host's index starts as; a nearly-full one by default. */
  readonly index?: RenderedMemoryIndex;
  /** The project notes the host lists; 115 by default. */
  readonly notes?: readonly MemoryNote[];
  /** When set, every `renderIndex()` rejects with it. */
  readonly renderIndexError?: Error;
}

interface Harness {
  readonly factory: HostMemoryCompact;
  /** The provider the parent chat holds: the real nax-memory tools, the notice wrapped round them. */
  readonly wrapped: ToolProvider;
  /** The provider as `resources.toolProviders` carries it, with no notice at all. */
  readonly original: ToolProvider;
  readonly logger: MockLogger;
  /** How many times a tool call asked the host for its index. */
  reads(): number;
  resetReads(): void;
  setIndex(index: RenderedMemoryIndex): void;
  setRenderIndexError(error: Error): void;
  /** The conversation the fixture is in, as the factory's `sessionId()` answers it. */
  setSession(id: string): void;
  /** Answer a compaction card with "cancel", which is what marks this conversation declined. */
  decline(): Promise<void>;
  /** Hold every index read until {@link Harness.releaseIndex}, so two calls meet inside one read. */
  holdIndex(): void;
  releaseIndex(): void;
  /**
   * Hold only the next index read until {@link Harness.releaseIndexOnce}, so one call can be
   * paused inside its read while another call's read proceeds.
   */
  holdIndexOnce(): void;
  releaseIndexOnce(): void;
  /** Fail the next `notes("project")` read, as a count that could not be read once would. */
  failNotesOnce(): void;
  /** Hold every note-count read until {@link Harness.releaseNotes}, so a claim can be paused. */
  holdNotes(): void;
  releaseNotes(): void;
  /**
   * Hold only the next note-count read until {@link Harness.releaseNotesOnce}: the call that
   * claimed a level is paused there, and a second call — or a compaction being declined — reads
   * its count without waiting behind it.
   */
  holdNotesOnce(): void;
  releaseNotesOnce(): void;
  /** How many times a tool call asked the host for its project note count. */
  notesReads(): number;
  /** Run one tool of the wrapped provider, as the parent model would. */
  run(name: string, input?: Record<string, unknown>): Promise<ToolResult>;
}

/** A factory over a fake host, and the wrapped provider it hands the parent chat. */
function harness(options: HarnessOptions = {}): Harness {
  let index = options.index ?? INDEX_NEARLY;
  let renderIndexError = options.renderIndexError;
  let reads = 0;
  let session = "s1";
  // When held, every index read waits here: two calls can then be inside one read at once, which
  // is the only way to reach the announcement race deterministically.
  let gate: { readonly promise: Promise<void>; release(): void } | undefined;
  // The same idea for the note count, which is the read a claim is held across.
  let notesGate: { readonly promise: Promise<void>; release(): void } | undefined;
  // A one-read hold: only the next read waits, so a second call is not caught behind the first.
  let gateOnce: { readonly promise: Promise<void>; release(): void } | undefined;
  let gateOnceArmed = false;
  let notesGateOnce: { readonly promise: Promise<void>; release(): void } | undefined;
  let notesGateOnceArmed = false;
  let notesRequests = 0;
  let notesFailing = false;
  const notes = options.notes ?? NOTES_115;
  const logger = makeLogger();
  const never = async (): Promise<never> => {
    throw new Error("the notice reads the index and the project notes only");
  };
  const memory: MemoryHost = {
    ...makeFakeMemoryHost("the notice reads the index and the project notes only"),
    // Present so the host can compact at all: AC-15 runs a real (stubbed-out) compaction.
    compactionCandidates: never,
    applyCompaction: never,
    renderIndex: async () => {
      reads += 1;
      if (gateOnceArmed) {
        gateOnceArmed = false;
        await gateOnce?.promise;
      }
      if (gate !== undefined) await gate.promise;
      if (renderIndexError !== undefined) throw renderIndexError;
      return index;
    },
    notes: async () => {
      notesRequests += 1;
      if (notesGateOnceArmed) {
        notesGateOnceArmed = false;
        await notesGateOnce?.promise;
      }
      if (notesGate !== undefined) await notesGate.promise;
      if (notesFailing) {
        notesFailing = false;
        throw new Error("the notes could not be read once");
      }
      return notes;
    },
    save: async () => SAVE_RESULT,
    search: async () => HITS,
    getNote: async () => null,
  };
  _hostMemoryCompactDeps.compactProjectMemory = async () => APPLIED;
  const original = createMemoryToolProvider(memory);
  const factory = createHostMemoryCompact({
    config: CONFIG,
    repoRoot: REPO_ROOT,
    memory,
    asks: { requestHostChoice: async () => "cancel" },
    currentModel: () => "acp:claude/opus",
    sessionId: () => session,
    logger,
  });
  const wrapped = factory.wrap(original);
  return {
    factory,
    wrapped,
    original,
    logger,
    reads: () => reads,
    resetReads: () => {
      reads = 0;
    },
    setIndex: (next) => {
      index = next;
    },
    setRenderIndexError: (error) => {
      renderIndexError = error;
    },
    setSession: (id) => {
      session = id;
    },
    decline: async () => {
      await factory.compactMemory({ approval: "card" });
    },
    holdIndex: () => {
      const held = Promise.withResolvers<void>();
      gate = { promise: held.promise, release: held.resolve };
    },
    releaseIndex: () => {
      const held = gate;
      gate = undefined;
      held?.release();
    },
    holdIndexOnce: () => {
      const held = Promise.withResolvers<void>();
      gateOnce = { promise: held.promise, release: held.resolve };
      gateOnceArmed = true;
    },
    releaseIndexOnce: () => {
      gateOnceArmed = false;
      const held = gateOnce;
      gateOnce = undefined;
      held?.release();
    },
    failNotesOnce: () => {
      notesFailing = true;
    },
    holdNotes: () => {
      const held = Promise.withResolvers<void>();
      notesGate = { promise: held.promise, release: held.resolve };
    },
    releaseNotes: () => {
      const held = notesGate;
      notesGate = undefined;
      held?.release();
    },
    holdNotesOnce: () => {
      const held = Promise.withResolvers<void>();
      notesGateOnce = { promise: held.promise, release: held.resolve };
      notesGateOnceArmed = true;
    },
    releaseNotesOnce: () => {
      notesGateOnceArmed = false;
      const held = notesGateOnce;
      notesGateOnce = undefined;
      held?.release();
    },
    notesReads: () => notesRequests,
    run: async (name, input = {}) => {
      const tool = (await wrapped.tools("/repo")).find((entry) => entry.localName === name);
      assertDefined(tool, `the ${name} tool`);
      return await tool.run(input, CONTEXT);
    },
  };
}

/** The tool names a provider offers, in the order it offers them. */
async function toolNames(provider: ToolProvider): Promise<readonly string[]> {
  return (await provider.tools("/repo")).map((tool) => tool.localName);
}

describe("the nax-memory provider's full-memory notice", () => {
  withDepsRestore(_hostMemoryCompactDeps);

  // AC-1
  test("AC-1 a save on a nearly-full index appends the nearly line after a newline", async () => {
    const h = harness();

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
  });

  // AC-2
  test("AC-2 a search result carries the notice after its JSON content", async () => {
    const h = harness();

    const result = await h.run("search", { text: "note" });

    expect(result.content).toBe(`${SEARCH_JSON}\n${NEARLY_LINE}`);
  });

  // AC-3
  test("AC-3 a second call at the same nearly level appends no notice", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);

    const second = await h.run("save", SAVE_INPUT);

    expect(second.content).toBe(SAVE_JSON);
  });

  // AC-3's other half: "once per conversation" has to hold when two calls are in flight at once,
  // not only when they are made one after another. Both are held inside the same index read, so
  // both have read the index and neither has recorded anything when the read is released.
  test("AC-3 two overlapping calls at the same nearly level carry one notice", async () => {
    const h = harness();
    h.holdIndex();

    const first = h.run("save", SAVE_INPUT);
    const second = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.reads(),
      (reads) => reads >= 2,
    );
    h.releaseIndex();
    const contents = (await Promise.all([first, second])).map((result) => result.content);

    expect(contents.filter((content) => content.endsWith(`\n${NEARLY_LINE}`))).toEqual([
      `${SAVE_JSON}\n${NEARLY_LINE}`,
    ]);
    expect(contents).toContain(SAVE_JSON);
  });

  // The other half of the claim: a notice that could not be built consumes nothing, so the level
  // is still owed. The claim is taken before the note count is read, which is what makes this the
  // case that proves the release.
  test("a notice that could not be built leaves its level owed", async () => {
    const h = harness();
    h.failNotesOnce();

    const first = await h.run("save", SAVE_INPUT);
    const second = await h.run("save", SAVE_INPUT);

    expect(first.content).toBe(SAVE_JSON);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    expect(second.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
  });

  // A claim belongs to the conversation that took it. Here one call is paused inside its note
  // count — the claim is taken, nothing is recorded — when the conversation is replaced: the new
  // conversation's own call must announce, and the paused call must neither record against the
  // new conversation nor speak its line into a result nobody will read any more.
  test("a claim taken before a session change cannot cost the new conversation its notice", async () => {
    const h = harness();
    h.holdNotes();

    const stale = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.notesReads(),
      (read) => read >= 1,
    );
    h.setSession("s2");
    h.factory.sessionChanged("s2");
    const current = h.run("save", SAVE_INPUT);
    h.releaseNotes();
    const [staleResult, currentResult] = await Promise.all([stale, current]);

    expect(currentResult.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
    // The stale call belonged to the conversation that was replaced, so it says nothing: the
    // result it would have annotated is no longer part of the conversation either.
    expect(staleResult.content).toBe(SAVE_JSON);
    // And the new conversation has now had its one notice: nothing is owed twice.
    const afterwards = await h.run("save", SAVE_INPUT);
    expect(afterwards.content).toBe(SAVE_JSON);
  });

  // The ordering the note count cannot reach: a call can also be paused *inside its index read*,
  // before there is a level to claim. It must take its generation when it starts, not when the
  // read answers — otherwise s1's call claims in s2 and spends the notice s2 is owed, while the
  // line lands on s1's result.
  test("a call paused inside its index read cannot spend the new conversation's notice", async () => {
    const h = harness();
    h.holdIndexOnce();

    const stale = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.reads(),
      (reads) => reads >= 1,
    );
    h.setSession("s2");
    h.factory.sessionChanged("s2");
    h.releaseIndexOnce();
    const staleResult = await stale;

    expect(staleResult.content).toBe(SAVE_JSON);
    // s2's first eligible call still carries s2's notice.
    const current = await h.run("save", SAVE_INPUT);
    expect(current.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
    // And it is one notice, not two.
    const afterwards = await h.run("save", SAVE_INPUT);
    expect(afterwards.content).toBe(SAVE_JSON);
  });

  // The note count is a second window: the claim is taken, and the person declines a compaction
  // while the count is read. The line is an instruction to offer a compaction, so it must not
  // reach a conversation that has just said no.
  test("a decline while the note count is read withholds the line", async () => {
    const h = harness();
    h.holdNotesOnce();

    const paused = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.notesReads(),
      (read) => read >= 1,
    );
    await h.decline();
    expect(h.factory.declined()).toBe(true);
    h.releaseNotesOnce();

    expect((await paused).content).toBe(SAVE_JSON);
  });

  // The same window across two calls: a nearly-full notice is built slowly, and another call
  // finds the index past its cap first. Announcing past-cap settles nearly, so the older, weaker
  // line must not arrive after the stronger one has already been spoken.
  test("a slow nearly line does not land after another call announced past-cap", async () => {
    const h = harness();
    h.holdNotesOnce();

    const nearly = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.notesReads(),
      (read) => read >= 1,
    );
    h.setIndex(INDEX_PAST_CAP);
    const pastCap = await h.run("save", SAVE_INPUT);
    h.releaseNotesOnce();

    expect(pastCap.content).toBe(`${SAVE_JSON}\n${PAST_CAP_LINE}`);
    expect((await nearly).content).toBe(SAVE_JSON);
  });

  // The same rule for the other reset: an applied compaction starts the count again, so a claim
  // taken before it must not mark the fresh conversation announced.
  test("a claim taken before an applied compaction cannot swallow the next notice", async () => {
    const h = harness();
    h.holdNotes();

    const stale = h.run("save", SAVE_INPUT);
    await waitForAsyncCondition(
      async () => h.notesReads(),
      (read) => read >= 1,
    );
    const report = await h.factory.compactMemory({ approval: "given" });
    h.releaseNotes();
    await stale;
    const afterwards = await h.run("save", SAVE_INPUT);

    expect(report.kind).toBe("applied");
    expect(afterwards.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
  });

  // AC-4
  test("AC-4 a later past-cap index appends the past-cap line once, though nearly was announced", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);
    h.setIndex(INDEX_PAST_CAP);

    const pastCap = await h.run("save", SAVE_INPUT);
    const again = await h.run("save", SAVE_INPUT);

    expect(pastCap.content).toBe(`${SAVE_JSON}\n${PAST_CAP_LINE}`);
    expect(again.content).toBe(SAVE_JSON);
  });

  // AC-5
  test("AC-5 a conversation whose first notice is past-cap never gets a nearly notice", async () => {
    const h = harness({ index: INDEX_PAST_CAP });
    const first = await h.run("save", SAVE_INPUT);
    h.setIndex(INDEX_NEARLY);

    const later = await h.run("save", SAVE_INPUT);

    expect(first.content).toBe(`${SAVE_JSON}\n${PAST_CAP_LINE}`);
    expect(later.content).toBe(SAVE_JSON);
  });

  // AC-6
  test("AC-6 a below-threshold index appends nothing", async () => {
    const h = harness({ index: INDEX_BELOW });

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-7
  test("AC-7 an isError result appends nothing", async () => {
    const h = harness();

    const result = await h.run("get", { slug: "missing" });

    expect(result.isError).toBe(true);
    expect(result.content).toBe("[memory] no note project/missing");
  });

  // AC-8
  test("AC-8 an isError result never reads the index", async () => {
    const h = harness();

    await h.run("get", { slug: "missing" });

    expect(h.reads()).toBe(0);
  });

  // AC-9
  test("AC-9 a declined conversation appends nothing", async () => {
    const h = harness();
    await h.decline();
    expect(h.factory.declined()).toBe(true);

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-10
  test("AC-10 a declined conversation never reads the index", async () => {
    const h = harness();
    await h.decline();
    h.resetReads();

    await h.run("save", SAVE_INPUT);

    expect(h.reads()).toBe(0);
  });

  // AC-11
  test("AC-11 once both levels are announced a call never reads the index", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);
    h.setIndex(INDEX_PAST_CAP);
    await h.run("save", SAVE_INPUT);
    h.resetReads();

    const result = await h.run("save", SAVE_INPUT);

    expect(h.reads()).toBe(0);
    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-12
  test("AC-12 a new session id makes the next nearly call append the nearly line again", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);
    h.setSession("s2");
    h.factory.sessionChanged("s2");

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
  });

  // AC-13
  test("AC-13 a new session id also clears the declined flag", async () => {
    const h = harness();
    await h.decline();
    h.setSession("s2");

    h.factory.sessionChanged("s2");

    expect(h.factory.declined()).toBe(false);
  });

  // AC-14
  test("AC-14 sessionChanged with the same id keeps the announced level", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);

    h.factory.sessionChanged("s1");
    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-15
  test("AC-15 an applied compaction clears the announced levels", async () => {
    const h = harness();
    await h.run("save", SAVE_INPUT);

    const report = await h.factory.compactMemory({ approval: "given" });
    const result = await h.run("save", SAVE_INPUT);

    expect(report.kind).toBe("applied");
    expect(result.content).toBe(`${SAVE_JSON}\n${NEARLY_LINE}`);
  });

  // AC-16
  test("AC-16 a renderIndex rejection returns the tool result unchanged", async () => {
    const h = harness({ renderIndexError: new Error("index unavailable") });

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toBe(SAVE_JSON);
  });

  // AC-17
  test("AC-17 a renderIndex rejection warns once", async () => {
    const h = harness({ renderIndexError: new Error("index unavailable") });

    await h.run("save", SAVE_INPUT);

    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });

  // AC-18
  test("AC-18 a 0.846 fill names 85% full", async () => {
    const h = harness();
    expect(memoryIndexFill(INDEX_NEARLY, 1000)).toBeCloseTo(0.846, 3);

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toContain("is 85% full");
  });

  // AC-19
  test("AC-19 the nearly line's note count is the host's project note count", async () => {
    const h = harness({ notes: [compactNote("alpha"), compactNote("beta"), compactNote("gamma")] });

    const result = await h.run("save", SAVE_INPUT);

    expect(result.content).toContain("(3 notes)");
  });

  // AC-20
  test("AC-20 the wrapped provider keeps the id, the tool names and the instructions", async () => {
    const h = harness();

    expect(h.wrapped.id).toBe("nax-memory");
    expect(h.wrapped.id).toBe(h.original.id);
    expect(await toolNames(h.wrapped)).toEqual(await toolNames(h.original));
    expect(await h.wrapped.instructions?.("/repo")).toBe(await h.original.instructions?.("/repo"));
  });

  // AC-21
  test("AC-21 each wrapped tool keeps the original's summaryFields, readOnly and cancelGraceMs", async () => {
    const h = harness();
    const fielded: ToolProvider = {
      id: "nax-memory",
      kind: "static",
      stages: ["*"],
      tools: async () => [FIELDED_TOOL],
    };

    const [wrapped] = await h.factory.wrap(fielded).tools("/repo");
    const originalSave = (await h.original.tools("/repo")).find((tool) => tool.localName === "save");
    const wrappedSave = (await h.wrapped.tools("/repo")).find((tool) => tool.localName === "save");

    expect(wrapped?.summaryFields).toEqual(["slug", "reason"]);
    expect(wrapped?.readOnly).toBe(true);
    expect(wrapped?.cancelGraceMs).toBe(25);
    expect(wrappedSave?.summaryFields).toEqual(originalSave?.summaryFields);
  });

  // The brief's "preserve all original run arguments and result metadata": only `content` is
  // touched, so a caller's input and context arrive unchanged and every other field of the
  // answer — `isError`, `audit`, `images` — is still there afterwards.
  test("the wrapper forwards the call unchanged and keeps every result field", async () => {
    const h = harness();
    const seen: { input: Record<string, unknown>; ctx: ToolRunContext }[] = [];
    const metadata: ToolProvider = {
      id: "nax-memory",
      kind: "static",
      stages: ["*"],
      tools: async () => [
        {
          ...FIELDED_TOOL,
          run: async (input, ctx) => {
            seen.push({ input, ctx });
            return { content: "note", isError: false, audit: { executed: ["echo", "hi"] } };
          },
        },
      ],
    };

    const [wrapped] = await h.factory.wrap(metadata).tools("/repo");
    assertDefined(wrapped, "the wrapped tool");
    const result = await wrapped.run({ slug: "note-a" }, CONTEXT);

    expect(seen).toEqual([{ input: { slug: "note-a" }, ctx: CONTEXT }]);
    expect(result.isError).toBe(false);
    expect(result.audit).toEqual({ executed: ["echo", "hi"] });
    expect(result.content).toBe(`note\n${NEARLY_LINE}`);
  });
});

describe("buildMemoryFullNotice", () => {
  // AC-22
  test("AC-22 a nearly-full index returns the nearly line", () => {
    const line = buildMemoryFullNotice({ project: "demo", fill: 85, notes: 115, omitted: 0 });

    expect(line).toBe(
      "[memory] project memory for demo is 85% full (115 notes). Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.",
    );
  });

  // AC-23
  test("AC-23 an index past its cap returns the past-cap line naming the omitted notes", () => {
    const line = buildMemoryFullNotice({ project: "demo", fill: 104, notes: 130, omitted: 7 });

    expect(line).toBe(
      "[memory] project memory for demo is past its cap: 7 notes are no longer listed in the index. Offer the user a compaction (nax-memory-compact__compact) at a natural pause; never compact without their explicit approval.",
    );
    expect(line).toContain("7 notes are no longer listed in the index");
  });
});
