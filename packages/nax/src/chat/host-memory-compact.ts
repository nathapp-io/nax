/**
 * host-memory-compact.ts — compaction the chat may run, and only after a person said yes.
 *
 * Memory's index is capped, so a project that keeps saving notes eventually cannot fit another
 * one. `nax memory compact` is the way out, and this is the same compaction behind the chat's
 * own surfaces: the `/memory compact` command (which is the answer, already given) and the
 * agent's `compact` tool, whose card is the question.
 *
 * ## Why the card is not optional
 *
 * A compaction spends a model call and rewrites memory — notes are retired and merged — which
 * a chat must never do to somebody's notes on its own initiative. The card names the project,
 * how full the index is, how many notes there are and the model that would run, offers
 * `compact` / `cancel`, and falls back to `cancel`: an unanswered card compacts nothing. It is
 * asked in `full` mode too, because full mode waives *approvals* for work the person asked
 * for, not the right to be asked about a rewrite of their notes.
 *
 * ## One at a time, and one answer per conversation
 *
 * Two compactions at once would each plan against the same candidates and the second would
 * lose its validation, so the second call is answered `busy` rather than queued: the card it
 * would have shown is the one already up. A `declined` answer is remembered for the rest of
 * the conversation, which is what stops the chat offering it again in the same session — and
 * only for this conversation. A card settled by a *session swap* (`asks.reset()` resolves it
 * with its fallback) or by an aborted turn is not an answer about the conversation that
 * replaced it, so the flag stays down; `sessionChanged` drops it when the session id itself
 * changes.
 *
 * ## What a chat is told
 *
 * Every exit is a report: one `kind` and one line, in the words `nax memory compact` prints,
 * so a chat surface speaks memory's vocabulary rather than a second one. Nothing here throws
 * at a chat: a compaction that fails is one `warn` and a `not-applied` line, and the
 * conversation carries on. A host that cannot compact at all (no `applyCompaction`, or a
 * proposal-writing mirror) is refused before a card is shown — asking for an approval nothing
 * could carry out would be a lie. The model is resolved before the card for the same reason:
 * a model that cannot be read must not cost the person a question.
 *
 * An abort is honoured while the card is up, and not after: `compactProjectMemory` takes no
 * signal, so a compaction the person approved runs to its end.
 *
 * The notice state a nearly-full index announces is US-005's; an applied compaction clears it
 * there.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { type ConfiguredModel, getProjectKey, memoryConfigOf, type NaxConfig } from "@/config";
import type { Logger } from "@/logger";
import { compactProjectMemory, type MemoryCompactOutcome, type MemoryHost, memoryIndexFill } from "@/memory";
import type { ChatAskController } from "./ask-controller";
import type { ChatCompactInput, ChatCompactReport } from "./chat-host-types";
import { compactModelOf } from "./compact-model";

/** The stage every line this factory logs is attributed to. */
const STAGE = "chat";

/** The tool name the card carries, in the chat's own namespace beside the tool asks. */
const TOOL = "nax-memory-compact";

/** The card's two answers. `cancel` is also its fallback: an unanswered card compacts nothing. */
const COMPACT_CHOICE = "compact";
const CANCEL_CHOICE = "cancel";

/** Why the question is being asked, in the card's own words. */
const ASK_REASON =
  "Memory is close to its size cap; a compaction retires stale notes and merges overlapping ones. " +
  "Every note it archives can be restored with nax memory undo.";

/** What a second call made while one is running is told. */
const BUSY_LINE = "[memory] a compaction is already running";

/** What a host with no apply behind it is told. */
const UNSUPPORTED_LINE = "[memory] this memory provider cannot compact";

/** What an aborted card is told: nothing was decided about this conversation. */
const CANCELLED_LINE = "[memory] compaction cancelled";

/** What a declined card is told — and what the chat is asked to remember. */
const DECLINED_LINE =
  "[memory] the user declined the compaction; do not offer it again in this conversation unless the user asks";

/** The one compaction orchestration this factory runs. Stubbed by tests. */
export const _hostMemoryCompactDeps: { compactProjectMemory: typeof compactProjectMemory } = {
  compactProjectMemory,
};

/** What `createHostMemoryCompact` is given by the chat that owns the conversation. */
export interface HostMemoryCompactInput {
  readonly config: NaxConfig;
  readonly repoRoot: string;
  /** The host being compacted; whether it can compact at all is read from it at each call. */
  readonly memory: MemoryHost;
  /** The controller the card goes through: the one every other chat card uses. */
  readonly asks: Pick<ChatAskController, "requestHostChoice">;
  /** The session's current model, read at each call: the user can switch model mid-session. */
  readonly currentModel: () => string;
  /** The session id the conversation is in, read at each call. */
  readonly sessionId: () => string;
  readonly logger: Pick<Logger, "warn">;
}

/** One compaction as the chat may ask for it, and the answer state a conversation keeps. */
export interface HostMemoryCompact {
  /** Run one compaction, asking the card first when the approval was not already given. */
  compactMemory(input: ChatCompactInput): Promise<ChatCompactReport>;
  /** Whether the user declined a compaction in the conversation that is open now. */
  declined(): boolean;
  /** The chat moved to another conversation: a different session id forgets the decline. */
  sessionChanged(id: string): void;
}

/** An applied outcome, as the one arm of the union that carries counts. */
type AppliedOutcome = Extract<MemoryCompactOutcome, { kind: "applied" }>;

/** The index as the whole percent every memory surface speaks in. */
function percent(fill: number): number {
  return Math.round(fill * 100);
}

/** A configured model as the card and the archive name it: a tier as written, an object as `<agent>/<model>`. */
function modelString(model: ConfiguredModel): string {
  return typeof model === "string" ? model : `${model.agent}/${model.model}`;
}

/**
 * The one line an applied compaction reports: what it changed, the fill it left, the undo.
 *
 * The same wording `nax memory compact` and the chat offer print, so the three surfaces read
 * alike. `fillAfter` is measured after the apply and is absent when the index could not be
 * re-read — the apply has already committed, so an unavailable measurement cannot hide the id.
 */
function appliedLine(outcome: AppliedOutcome): string {
  const mergedNotes = outcome.result.merged.reduce((total, merge) => total + merge.from.length, 0);
  const after = outcome.fillAfter === null ? "unavailable" : `${percent(outcome.fillAfter)}%`;
  return (
    `Compacted memory: retired ${outcome.result.retired.length}, ` +
    `merged ${mergedNotes} into ${outcome.result.merged.length} ` +
    `(${percent(outcome.preview.fillBefore)}% -> ${after}). ` +
    `Undo: nax memory undo ${outcome.result.id}`
  );
}

/** The card's summary: the project, the measured fill, the note count and the model that would run. */
function summaryOf(summary: {
  readonly project: string;
  readonly fill: number;
  readonly notes: number;
  readonly model: ConfiguredModel;
}): string {
  return (
    `Compact memory for ${summary.project} (${percent(summary.fill)}% full, ${summary.notes} notes) ` +
    `with ${modelString(summary.model)}?`
  );
}

/** Whether this host has an apply behind it at all: a proposal-writing or read-only mirror does not. */
function canCompact(memory: MemoryHost): boolean {
  if (memory.compactionCandidates === undefined || memory.applyCompaction === undefined) return false;
  return memory.writeMode !== "proposal";
}

/**
 * Create the chat's compaction factory.
 *
 * @param input.config - The loaded config: its `name` names the project, its `memory` block the index cap
 * @param input.repoRoot - The repository whose mirror is compacted
 * @param input.logger - Where a failed compaction is reported, once
 */
export function createHostMemoryCompact(input: HostMemoryCompactInput): HostMemoryCompact {
  const memory = memoryConfigOf(input.config);
  const project = getProjectKey(input.config, input.repoRoot);
  /** One compaction at a time, cleared on every exit — a throw included. */
  let running = false;
  /** True once the user declined in the conversation that is open now. */
  let declinedHere = false;
  /** The last session id this factory saw, which is what makes `sessionChanged` a change. */
  let lastSession = input.sessionId();

  /**
   * Show the card and read the answer.
   *
   * `undefined` means the person approved. Every other answer is the report to return — and
   * only an answer given *in the conversation that asked* marks that conversation declined:
   * `asks.reset()` on a session swap settles an open card with its fallback, and an aborted
   * turn is not a decision about memory at all.
   */
  async function ask(model: ConfiguredModel, signal: AbortSignal | undefined): Promise<ChatCompactReport | undefined> {
    const [index, notes] = await Promise.all([input.memory.renderIndex(), input.memory.notes("project")]);
    // Read here, immediately before the card goes up, never before the reads above: a session
    // the host moved to while they were in flight is the session the card is shown in, so its
    // answer is that conversation's answer.
    const openedIn = input.sessionId();
    const answer = await input.asks.requestHostChoice({
      tool: TOOL,
      summary: summaryOf({
        project,
        fill: memoryIndexFill(index, memory.indexBytes),
        notes: notes.length,
        model,
      }),
      reason: ASK_REASON,
      choices: [
        { id: COMPACT_CHOICE, label: "Compact" },
        { id: CANCEL_CHOICE, label: "Cancel" },
      ],
      fallback: CANCEL_CHOICE,
      ...(signal === undefined ? {} : { signal }),
    });
    if (answer === COMPACT_CHOICE) return undefined;
    if (signal?.aborted) return { kind: "cancelled", line: CANCELLED_LINE };
    if (input.sessionId() === openedIn) declinedHere = true;
    return { kind: "declined", line: DECLINED_LINE };
  }

  /** The billed half: one compaction the person has already approved, reported as one line. */
  async function compact(model: ConfiguredModel): Promise<ChatCompactReport> {
    const outcome = await _hostMemoryCompactDeps.compactProjectMemory({
      config: input.config,
      repoRoot: input.repoRoot,
      host: input.memory,
      dryRun: false,
      // The approval *is* the confirmation: the card the person answered showed the question,
      // and `compactProjectMemory`'s own preview has nothing to add to it.
      confirm: async () => true,
      model,
    });
    if (outcome.kind === "applied") return { kind: "applied", line: appliedLine(outcome) };
    return { kind: "not-applied", line: `[memory] compaction did not apply: ${outcome.kind}` };
  }

  /** One compaction, from the capability refusal to the line it reports. */
  async function run(request: ChatCompactInput): Promise<ChatCompactReport> {
    if (!canCompact(input.memory)) return { kind: "unsupported", line: UNSUPPORTED_LINE };
    try {
      const model = compactModelOf(request.model ?? input.currentModel());
      if (request.approval === "card") {
        const answer = await ask(model, request.signal);
        if (answer !== undefined) return answer;
      }
      return await compact(model);
    } catch (error) {
      // A chat is not a place to fail: a model that cannot be read, an unreadable index or a
      // compaction that threw is one warn and a line, and the conversation carries on.
      input.logger.warn(STAGE, "memory compaction failed", { error: errorMessage(error) });
      return { kind: "not-applied", line: `[memory] compaction failed: ${errorMessage(error)}` };
    }
  }

  return {
    async compactMemory(request: ChatCompactInput): Promise<ChatCompactReport> {
      if (running) return { kind: "busy", line: BUSY_LINE };
      running = true;
      try {
        return await run(request);
      } finally {
        running = false;
      }
    },
    declined: () => declinedHere,
    sessionChanged(id: string): void {
      if (id === lastSession) return;
      lastSession = id;
      declinedHere = false;
    },
  };
}
