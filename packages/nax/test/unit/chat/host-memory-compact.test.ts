/**
 * host-memory-compact.test.ts — compaction a person approved, as the chat factory runs it.
 *
 * The factory is one flow with five obligations, and each case pins one: the busy mark, the
 * capability refusal, the model it resolves, the card it shows and what each answer means, and
 * the one line every outcome reports. Nothing here boots a runtime or reads a mirror —
 * `_hostMemoryCompactDeps.compactProjectMemory` is replaced for every case, and the host
 * double answers only the three members the factory reads (the index, the project notes and
 * whether it can compact at all).
 *
 * The ask controller is the **real** one, with one recording deck in front of it: the cards
 * asserted on are the cards a chat would actually show, and the deck is what proves
 * `requestHostChoice` ran before the compaction did. A card's answers are given the way a chat
 * gives them — `resolveChoice` for an answer, `reset()` for a session swap, an abort for a turn
 * the user stopped, and a zero approval timeout for a card nobody answered.
 *
 * Three numbers are deliberate. The index is 846 bytes under a 1000-byte cap, so the fill is
 * 0.846 and the card must read 85% — 0.846 is what proves the card rounds rather than floors.
 * There are 115 project notes, which is the count the card names. And the config's `name`
 * differs from the repository root's basename, so "<project>" proves `getProjectKey` was
 * consulted rather than a path's last segment.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { MemoryNote, RenderedMemoryIndex } from "@nathapp/nax-agent";
import {
  compactNote,
  type MockLogger,
  makeFakeMemoryHost,
  makeLogger,
  makeNaxConfig,
  waitForAsyncCondition,
  withDepsRestore,
} from "@test/helpers";
import {
  type ChatAskController,
  createChatAskController,
  type HostChoiceAsk,
  type HostChoiceCard,
} from "@/chat/ask-controller";
import type { ChatCompactInput, ChatCompactReport } from "@/chat/chat-host-types";
import type { ChatMode } from "@/chat/chat-mode";
import { _hostMemoryCompactDeps, createHostMemoryCompact, type HostMemoryCompact } from "@/chat/host-memory-compact";
import type { CompactProjectMemoryInput, MemoryCompactOutcome, MemoryCompactPreview, MemoryHost } from "@/memory";

/** The config every case runs under: a project name that is not the repository's basename. */
const CONFIG = makeNaxConfig({ name: "nax-host-memory", memory: { indexBytes: 1000 } });

/** A repository root whose basename is *not* the project key, so the card proves `getProjectKey`. */
const REPO_ROOT = "/repo/some-other-basename";

/** 846 bytes against a 1000-byte cap: a fill of 0.846, which a card must round to 85%. */
const INDEX_846: RenderedMemoryIndex = { text: "x".repeat(846), omitted: 0 };

/** The 115 project notes the card counts. */
const NOTES_115: readonly MemoryNote[] = Array.from({ length: 115 }, (_, index) => compactNote(`note-${index}`));

/** The preview a compaction reaches once the person has approved it. */
const PREVIEW: MemoryCompactPreview = {
  plan: { retire: [{ slug: "alpha", reason: "it shipped" }], merge: [] },
  dropped: [],
  fillBefore: 0.85,
  notesBefore: 3,
  notesAfter: 2,
};

/**
 * An applied compaction whose three counts are all distinct — 2 retired, 3 merged into 1 — so
 * a line that swapped any two of them could not match.
 */
const APPLIED: MemoryCompactOutcome = {
  kind: "applied",
  preview: PREVIEW,
  result: {
    id: "20261125T101500Z-3fa2c1",
    retired: ["alpha", "beta"],
    merged: [{ from: ["gamma", "delta", "epsilon"], into: "gamma" }],
    notesBefore: 5,
    notesAfter: 1,
  },
  fillAfter: 0.41,
};

/** An applied compaction whose fill could not be measured after the apply. */
const APPLIED_UNAVAILABLE: MemoryCompactOutcome = { ...APPLIED, fillAfter: null };

/** What {@link APPLIED} reads as, spelled once. */
const APPLIED_LINE =
  "Compacted memory: retired 2, merged 3 into 1 (85% -> 41%). Undo: nax memory undo 20261125T101500Z-3fa2c1";

/** What a `nothing-to-compact` outcome at 85% full reads as. */
const NOTHING_TO_COMPACT_LINE = "[memory] nothing to compact (85% full): no note can be retired or merged";

/** The line a second call made while one is running reports. */
const BUSY_LINE = "[memory] a compaction is already running";

/** The line a host with no apply behind it reports. */
const UNSUPPORTED_LINE = "[memory] this memory provider cannot compact";

/** The line a declined card reports. */
const DECLINED_LINE =
  "[memory] the user declined the compaction; do not offer it again in this conversation unless the user asks";

interface FixtureOptions {
  /** What `currentModel()` answers; a session model by default. */
  readonly model?: string;
  /** What `sessionId()` answers. */
  readonly session?: string;
  readonly mode?: ChatMode;
  /** A zero timeout leaves the card to its fallback on the next timer tick. */
  readonly approvalTimeoutMs?: number;
  readonly index?: RenderedMemoryIndex;
  readonly notes?: readonly MemoryNote[];
  readonly writeMode?: "direct" | "proposal";
  /** `false` composes a host with no `compactionCandidates` member at all. */
  readonly capabilities?: boolean;
  readonly outcome?: MemoryCompactOutcome;
  /** When set, `compactProjectMemory` rejects with it. */
  readonly compactThrows?: Error;
  /**
   * A session the host moves to while the card's own reads are still in flight — the swap the
   * card must still be judged against, since the card is opened in the session it lands on.
   */
  readonly swapSessionDuringReads?: string;
}

interface Fixture {
  readonly factory: HostMemoryCompact;
  /** The real controller the cards go through, so their content is the chat's own. */
  readonly controller: ChatAskController;
  /** Every card the factory asked for, in the order it asked. */
  readonly cards: HostChoiceCard[];
  /** What happened, in order: "ask" and "compact". */
  readonly order: string[];
  /** Every compaction the seam was handed, in order. */
  readonly compacted: CompactProjectMemoryInput[];
  readonly logger: MockLogger;
  setModel(model: string): void;
  setSession(id: string): void;
}

const controllers: ChatAskController[] = [];

afterEach(() => {
  for (const asks of controllers.splice(0)) asks.reset();
});

/** A member that must never be reached: a capability check reads whether it is there, nothing more. */
const neverReached = async (): Promise<never> => {
  throw new Error("the factory only asks whether this member exists");
};

/** The factory, the controller behind its cards, and the seams one case measures. */
function fixture(options: FixtureOptions = {}): Fixture {
  let model = options.model ?? "acp:claude/opus[high]";
  let session = options.session ?? "session-1";
  const cards: HostChoiceCard[] = [];
  const order: string[] = [];
  const compacted: CompactProjectMemoryInput[] = [];
  const logger = makeLogger();
  const controller = createChatAskController({
    mode: options.mode ?? "guarded",
    ...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
    answer: () => {},
  });
  controllers.push(controller);
  _hostMemoryCompactDeps.compactProjectMemory = async (input) => {
    order.push("compact");
    compacted.push(input);
    if (options.compactThrows !== undefined) throw options.compactThrows;
    return options.outcome ?? APPLIED;
  };
  const memory: MemoryHost = {
    ...makeFakeMemoryHost("this host reads only the index, the project notes and its capabilities"),
    ...(options.writeMode === undefined ? {} : { writeMode: options.writeMode }),
    ...((options.capabilities ?? true) ? { compactionCandidates: neverReached, applyCompaction: neverReached } : {}),
    renderIndex: async () => {
      // The swap lands between the call and its card: the host moved session, told the factory,
      // and only then does the card go up — in the session that is now open.
      if (options.swapSessionDuringReads !== undefined) {
        session = options.swapSessionDuringReads;
        factory.sessionChanged(options.swapSessionDuringReads);
      }
      return options.index ?? INDEX_846;
    },
    notes: async () => options.notes ?? NOTES_115,
  };
  const factory = createHostMemoryCompact({
    config: CONFIG,
    repoRoot: REPO_ROOT,
    memory,
    // The deck records the ask and its place in the order; the real controller shows the card.
    asks: {
      requestHostChoice: (card) => {
        cards.push(card);
        order.push("ask");
        return controller.requestHostChoice(card);
      },
    },
    currentModel: () => model,
    sessionId: () => session,
    logger,
  });
  return {
    factory,
    controller,
    cards,
    order,
    compacted,
    logger,
    setModel: (next) => {
      model = next;
    },
    setSession: (next) => {
      session = next;
    },
  };
}

/** The open host-choice cards, waiting until at least one is up. */
async function choiceCards(asks: ChatAskController): Promise<readonly HostChoiceAsk[]> {
  return await waitForAsyncCondition(
    async () => asks.pending().filter((ask): ask is HostChoiceAsk => ask.type === "host_choice"),
    (cards) => cards.length > 0,
  );
}

/** The one open host-choice card. */
async function choiceCard(asks: ChatAskController): Promise<HostChoiceAsk> {
  const card = (await choiceCards(asks))[0];
  if (card === undefined) throw new Error("no host choice card");
  return card;
}

/**
 * Run one card-mode call, answer its card with `choice`, and report what it came to.
 *
 * @param f - The fixture, which keeps the card and the order it was asked in
 * @param choice - The choice id the person picks
 * @param input - Anything the call carries besides the approval it asks for
 */
async function answerWith(
  f: Fixture,
  choice: string,
  input: Partial<ChatCompactInput> = {},
): Promise<ChatCompactReport> {
  const running = f.factory.compactMemory({ approval: "card", ...input });
  const card = await choiceCard(f.controller);
  f.controller.resolveChoice(card.requestId, choice);
  return await running;
}

describe("createHostMemoryCompact", () => {
  withDepsRestore(_hostMemoryCompactDeps);

  // AC-1
  test("AC-1 a card-mode call on acp:claude/opus[high] compacts on the claude agent's opus model", async () => {
    const f = fixture();

    await answerWith(f, "compact");

    expect(f.compacted[0]?.model).toEqual({ agent: "claude", model: "opus" });
  });

  // AC-2
  test("AC-2 a named openrouter/x model compacts as a native model, whatever the session runs", async () => {
    const f = fixture();

    await answerWith(f, "compact", { model: "openrouter/x" });

    expect(f.compacted[0]?.model).toEqual({ agent: "native", model: "openrouter/x" });
  });

  test("a model-less ACP session names its balanced tier on the card and in the compaction", async () => {
    const f = fixture({ model: "acp:claude" });

    await answerWith(f, "compact");

    expect(f.cards[0]?.summary).toContain("with claude/balanced?");
    expect(f.compacted[0]?.model).toEqual({ agent: "claude", tier: "balanced" });
  });

  test("a model-less ACP session whose agent has no balanced tier is refused before the card (#3228)", async () => {
    const f = fixture({ model: "acp:codex" });

    const report = await f.factory.compactMemory({ approval: "card" });

    expect(report.kind).toBe("not-applied");
    expect(report.line).toContain('Agent "codex" declares no tier "balanced"');
    expect(f.order).toEqual([]);
  });

  // AC-2's neighbour: a session model that names a tier stays the string it was written as, in
  // the model the compaction runs with and in the card that asks about it.
  test("a tier-named session model compacts on that tier and the card names it", async () => {
    const f = fixture({ model: "balanced" });

    await answerWith(f, "compact");

    expect(f.compacted[0]?.model).toBe("balanced");
    expect(f.cards[0]?.summary).toBe("Compact memory for nax-host-memory (85% full, 115 notes) with balanced?");
  });

  // AC-3
  test("AC-3 the card is asked exactly once, before the compaction runs", async () => {
    const f = fixture();

    await answerWith(f, "compact");

    expect(f.cards).toHaveLength(1);
    expect(f.order).toEqual(["ask", "compact"]);
  });

  // AC-4
  test("AC-4 the card carries the nax-memory-compact tool", async () => {
    const f = fixture();

    await answerWith(f, "cancel");

    expect(f.cards[0]?.tool).toBe("nax-memory-compact");
  });

  // AC-5
  test("AC-5 an unanswered card falls back to cancel", async () => {
    const f = fixture();

    await answerWith(f, "cancel");

    expect(f.cards[0]?.fallback).toBe("cancel");
  });

  // AC-6
  test("AC-6 the card offers compact then cancel", async () => {
    const f = fixture();

    await answerWith(f, "cancel");

    expect(f.cards[0]?.choices).toEqual([
      { id: "compact", label: "Compact" },
      { id: "cancel", label: "Cancel" },
    ]);
  });

  // AC-7
  test("AC-7 the card names the project, the rounded fill, the note count and the model", async () => {
    const f = fixture({ model: "acp:claude/opus" });

    await answerWith(f, "cancel");

    expect(f.cards[0]?.summary).toBe("Compact memory for nax-host-memory (85% full, 115 notes) with claude/opus?");
  });

  // AC-8
  test("AC-8 full mode still shows the card before any compaction", async () => {
    const f = fixture({ mode: "full" });

    const running = f.factory.compactMemory({ approval: "card" });
    const card = await choiceCard(f.controller);

    expect(f.cards).toHaveLength(1);
    expect(f.order).toEqual(["ask"]);

    f.controller.resolveChoice(card.requestId, "compact");
    await running;
    expect(f.compacted).toHaveLength(1);
  });

  // AC-9
  test("AC-9 answering cancel never compacts", async () => {
    const f = fixture();

    await answerWith(f, "cancel");

    expect(f.compacted).toEqual([]);
  });

  // AC-10
  test("AC-10 answering cancel reports declined", async () => {
    const f = fixture();

    const report = await answerWith(f, "cancel");

    expect(report.kind).toBe("declined");
  });

  // AC-11
  test("AC-11 answering cancel asks the chat not to offer it again in this conversation", async () => {
    const f = fixture();

    const report = await answerWith(f, "cancel");

    expect(report.line).toContain("do not offer it again in this conversation");
    expect(report.line).toBe(DECLINED_LINE);
  });

  // AC-12
  test("AC-12 answering cancel marks the current conversation declined", async () => {
    const f = fixture();

    await answerWith(f, "cancel");

    expect(f.factory.declined()).toBe(true);
  });

  // AC-13
  test("AC-13 a card nobody answered falls back to cancel and reports declined", async () => {
    const f = fixture({ approvalTimeoutMs: 0 });

    const report = await f.factory.compactMemory({ approval: "card" });

    expect(f.cards).toHaveLength(1);
    expect(report).toEqual({ kind: "declined", line: DECLINED_LINE });
  });

  // AC-14
  test("AC-14 a card nobody answered marks the current conversation declined", async () => {
    const f = fixture({ approvalTimeoutMs: 0 });

    await f.factory.compactMemory({ approval: "card" });

    expect(f.factory.declined()).toBe(true);
  });

  // AC-15
  test("AC-15 a card cancelled by an aborted signal reports cancelled", async () => {
    const f = fixture();
    const abort = new AbortController();
    const running = f.factory.compactMemory({ approval: "card", signal: abort.signal });
    await choiceCard(f.controller);

    abort.abort();
    const report = await running;

    expect(report).toEqual({ kind: "cancelled", line: "[memory] compaction cancelled" });
  });

  // AC-16
  test("AC-16 a card cancelled by an aborted signal does not mark the conversation declined", async () => {
    const f = fixture();
    const abort = new AbortController();
    const running = f.factory.compactMemory({ approval: "card", signal: abort.signal });
    await choiceCard(f.controller);

    abort.abort();
    await running;

    expect(f.factory.declined()).toBe(false);
  });

  // AC-17
  test("AC-17 a card settled by a session swap does not mark the new conversation declined", async () => {
    const f = fixture();
    const running = f.factory.compactMemory({ approval: "card" });
    await choiceCard(f.controller);

    // The swap: the host moves to another session, tells the factory, and `reset()` settles
    // the card that was still up with its fallback.
    f.setSession("session-2");
    f.factory.sessionChanged("session-2");
    f.controller.reset();
    const report = await running;

    expect(report.kind).toBe("declined");
    expect(f.factory.declined()).toBe(false);
  });

  // F1: the card is opened in whatever session is current when it goes up, so a swap that lands
  // while its own index and note reads are in flight must not be read as "a different
  // conversation answered" — the cancel belongs to the session the card was shown in.
  test("F1 a session swap during the card's reads still marks the open conversation declined", async () => {
    const f = fixture({ swapSessionDuringReads: "session-2" });

    const report = await answerWith(f, "cancel");

    expect(report.kind).toBe("declined");
    expect(f.factory.declined()).toBe(true);
  });

  // AC-18
  test("AC-18 answering compact compacts once with dryRun false", async () => {
    const f = fixture();

    await answerWith(f, "compact");

    expect(f.compacted).toHaveLength(1);
    expect(f.compacted[0]?.dryRun).toBe(false);
  });

  // AC-19
  test("AC-19 the confirm the compaction is handed answers true", async () => {
    const f = fixture();

    await answerWith(f, "compact");

    expect(await f.compacted[0]?.confirm(PREVIEW)).toBe(true);
  });

  // AC-20
  test("AC-20 an applied outcome reports applied", async () => {
    const f = fixture();

    const report = await answerWith(f, "compact");

    expect(report.kind).toBe("applied");
  });

  // AC-21
  test("AC-21 an applied outcome reports the counts, the fill it left and the undo", async () => {
    const f = fixture();

    const report = await answerWith(f, "compact");

    expect(report.line).toBe(APPLIED_LINE);
  });

  // AC-22
  test("AC-22 an applied outcome whose fill is unavailable says so in the bracket", async () => {
    const f = fixture({ outcome: APPLIED_UNAVAILABLE });

    const report = await answerWith(f, "compact");

    expect(report.line).toBe(APPLIED_LINE.replace("(85% -> 41%)", "(85% -> unavailable)"));
  });

  // AC-23
  test("AC-23 a nothing-to-compact outcome reports not-applied with the fill", async () => {
    const f = fixture({ outcome: { kind: "nothing-to-compact", fill: 0.85 } });

    const report = await answerWith(f, "compact");

    expect(report).toEqual({ kind: "not-applied", line: NOTHING_TO_COMPACT_LINE });
  });

  // #3091: the agent can only explain a rejected plan if the line carries why.
  test("an invalid outcome reports not-applied with every reason", async () => {
    const f = fixture({
      outcome: { kind: "invalid", reasons: ["first reason", 'merge target "a\nb": second reason'] },
    });

    const report = await f.factory.compactMemory({ approval: "given" });

    expect(report).toEqual({
      kind: "not-applied",
      line: '[memory] compaction did not apply: the plan was rejected (first reason; merge target "a b": second reason)',
    });
  });

  // AC-24
  test("AC-24 a compaction that throws reports not-applied with the message", async () => {
    const f = fixture({ compactThrows: new Error("boom") });

    const report = await answerWith(f, "compact");

    expect(report).toEqual({ kind: "not-applied", line: "[memory] compaction failed: boom" });
  });

  // AC-25
  test("AC-25 a compaction that throws warns once and lets the chat carry on", async () => {
    const f = fixture({ compactThrows: new Error("boom") });

    const report = await answerWith(f, "compact");

    expect(report.kind).toBe("not-applied");
    expect(f.logger.warn).toHaveBeenCalledTimes(1);
  });

  // AC-26
  test("AC-26 a proposal-writing host reports unsupported", async () => {
    const f = fixture({ writeMode: "proposal" });

    const report = await f.factory.compactMemory({ approval: "card" });

    expect(report).toEqual({ kind: "unsupported", line: UNSUPPORTED_LINE });
  });

  // AC-27
  test("AC-27 a proposal-writing host is refused before a card is shown", async () => {
    const f = fixture({ writeMode: "proposal" });

    await f.factory.compactMemory({ approval: "card" });

    expect(f.cards).toEqual([]);
    expect(f.order).toEqual([]);
  });

  // AC-28
  test("AC-28 a proposal-writing host never compacts", async () => {
    const f = fixture({ writeMode: "proposal" });

    await f.factory.compactMemory({ approval: "card" });

    expect(f.compacted).toEqual([]);
  });

  // AC-29
  test("AC-29 a host without the compaction members reports unsupported and does nothing else", async () => {
    const f = fixture({ capabilities: false });

    const report = await f.factory.compactMemory({ approval: "card" });

    expect(report).toEqual({ kind: "unsupported", line: UNSUPPORTED_LINE });
    expect(f.cards).toEqual([]);
    expect(f.compacted).toEqual([]);
  });

  // AC-30
  test("AC-30 a second call while the first waits on its card reports busy", async () => {
    const f = fixture();
    const first = f.factory.compactMemory({ approval: "card" });
    const card = await choiceCard(f.controller);

    const second = await f.factory.compactMemory({ approval: "card" });

    expect(second).toEqual({ kind: "busy", line: BUSY_LINE });

    f.controller.resolveChoice(card.requestId, "cancel");
    await first;
  });

  // AC-31
  test("AC-31 a second call while the first waits on its card asks no second card", async () => {
    const f = fixture();
    const first = f.factory.compactMemory({ approval: "card" });
    const card = await choiceCard(f.controller);

    await f.factory.compactMemory({ approval: "card" });

    expect(f.cards).toHaveLength(1);

    f.controller.resolveChoice(card.requestId, "cancel");
    await first;
  });

  // AC-32
  test("AC-32 a second call while the first waits on its card compacts nothing", async () => {
    const f = fixture();
    const first = f.factory.compactMemory({ approval: "card" });
    const card = await choiceCard(f.controller);

    await f.factory.compactMemory({ approval: "card" });
    f.controller.resolveChoice(card.requestId, "cancel");
    await first;

    expect(f.compacted).toEqual([]);
  });

  // AC-33
  test("AC-33 a call after a declined one is not busy: it reaches the card again", async () => {
    const f = fixture();

    const first = await answerWith(f, "cancel");
    const second = await answerWith(f, "cancel");

    expect(first.kind).toBe("declined");
    expect(second.kind).toBe("declined");
    expect(f.cards).toHaveLength(2);
  });

  // AC-34
  test("AC-34 an unknown acp model fails the compaction", async () => {
    const f = fixture();

    const report = await f.factory.compactMemory({ approval: "card", model: "acp:nosuch" });

    expect(report.kind).toBe("not-applied");
    expect(report.line.startsWith("[memory] compaction failed:")).toBe(true);
    expect(f.logger.warn).toHaveBeenCalledTimes(1);
  });

  // AC-35
  test("AC-35 an unknown acp model is refused before a card is shown", async () => {
    const f = fixture();

    await f.factory.compactMemory({ approval: "card", model: "acp:nosuch" });

    expect(f.cards).toEqual([]);
    expect(f.compacted).toEqual([]);
  });

  // AC-36
  test("AC-36 an approval already given compacts without asking", async () => {
    const f = fixture();

    const report = await f.factory.compactMemory({ approval: "given" });

    expect(f.cards).toEqual([]);
    expect(f.compacted).toHaveLength(1);
    expect(report.kind).toBe("applied");
  });

  // AC-37
  test.each([
    ["the model's reply held no RETIRE, MERGE or NONE line", { kind: "unparseable" }],
    ["dry-run", { kind: "dry-run", preview: PREVIEW }],
    ["declined", { kind: "declined", preview: PREVIEW }],
    ["unsupported", { kind: "unsupported" }],
  ] as readonly [string, MemoryCompactOutcome][])(
    "AC-37 a %s outcome reports not-applied naming it",
    async (kind, outcome) => {
      const f = fixture({ outcome });

      const report = await f.factory.compactMemory({ approval: "given" });

      expect(report).toEqual({ kind: "not-applied", line: `[memory] compaction did not apply: ${kind}` });
    },
  );

  // The declined flag's own contract, which US-004's swap wiring relies on.
  test("sessionChanged clears a declined conversation for a new session id", async () => {
    const f = fixture();
    await answerWith(f, "cancel");

    f.setSession("session-2");
    f.factory.sessionChanged("session-2");

    expect(f.factory.declined()).toBe(false);
  });

  test("sessionChanged keeps a declined conversation for the same session id", async () => {
    const f = fixture();
    await answerWith(f, "cancel");

    f.factory.sessionChanged("session-1");

    expect(f.factory.declined()).toBe(true);
  });
});
