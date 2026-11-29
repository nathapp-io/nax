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
 * ## The notice on the parent chat's memory results
 *
 * `wrap` is the other half: the `nax-memory` provider the *parent* chat holds, with one extra
 * line on a tool result when this conversation still has something to hear about the index.
 * Two levels, announced once each — `nearly` when the fill passes the threshold, `past-cap`
 * when the index has already started leaving notes out — and both settle for good once the
 * person has declined a compaction or once a compaction has been applied. A conversation is
 * one session id, so `sessionChanged` is what starts the counting again.
 *
 * An abort is honoured while the card is up, and not after: `compactProjectMemory` takes no
 * signal, so a compaction the person approved runs to its end.
 */
import type { ProviderTool, RenderedMemoryIndex, ToolProvider, ToolResult, ToolRunContext } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { type ConfiguredModel, getProjectKey, type MemoryConfig, memoryConfigOf, type NaxConfig } from "@/config";
import type { Logger } from "@/logger";
import {
  compactProjectMemory,
  type MemoryCompactOutcome,
  type MemoryHost,
  memoryIndexFill,
  memoryNearlyFull,
} from "@/memory";
import { buildMemoryCompactToolInstructions, buildMemoryFullNotice, MEMORY_COMPACT_TOOL_DESCRIPTION } from "@/prompts";
import type { ChatAskController } from "./ask-controller";
import type { ChatCompactInput, ChatCompactReport, ChatHostDeps } from "./chat-host-types";
import { compactModelOf } from "./compact-model";
import type { ChatSessionHandle } from "./open-chat-session";

/** The stage every line this factory logs is attributed to. */
const STAGE = "chat";

/**
 * The provider id, and the tool name the card carries: `nax-memory-compact__compact` on the
 * wire. A separate provider from `nax-memory` because that one is shared with `nax run` and
 * with every subagent, and neither may compact.
 */
const PROVIDER_ID = "nax-memory-compact";

/**
 * The stages a chat session resolves its providers at, and no others.
 *
 * A chat runs on either transport, and each resolves at its own stage: an ACP brain through
 * `chatAcpTools`, which resolves at `chat` (`acp-tools.ts`), and the native backend at
 * `session` (`session-tool-support.ts`). Both are listed because a tool that attached at only
 * one stage would be silently absent on the other half of the chats nax opens.
 *
 * `run` is deliberately absent: `nax run` never compacts, and this list keeps the tool inert
 * there even if the provider ever reached a run's list.
 */
const CHAT_STAGES: readonly string[] = ["chat", "session"];

/** The card's two answers. `cancel` is also its fallback: an unanswered card compacts nothing. */
const COMPACT_CHOICE = "compact";
const CANCEL_CHOICE = "cancel";

/** What the tool answers when the model names a model it cannot use. */
const MODEL_REFUSAL = "[memory] compact: model must be a non-empty string";

/**
 * The one report line that means the compaction *threw* rather than decided. A refusal the
 * factory reached on purpose — busy, declined, nothing to compact — is a normal answer.
 */
const FAILED_PREFIX = "[memory] compaction failed";

/** The `compact` tool's input: one optional model, and nothing else. */
const COMPACT_SCHEMA = {
  type: "object",
  properties: { model: { type: "string", minLength: 1 } },
  additionalProperties: false,
};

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

/**
 * The seams this factory's chat wiring reads. `compactProjectMemory` is stubbed to drive one
 * compaction; `createHostMemoryCompact` is wrapped to watch the factory the host composed —
 * above all the `sessionChanged` calls its swap sites make — while it still runs the real one.
 */
export const _hostMemoryCompactDeps: {
  compactProjectMemory: typeof compactProjectMemory;
  createHostMemoryCompact: typeof createHostMemoryCompact;
} = {
  compactProjectMemory,
  createHostMemoryCompact,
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
  /**
   * The `nax-memory-compact` provider the parent chat opens with (US-004). Its one tool calls
   * `compactMemory` with the card approval, so a compaction the agent asks for is always the
   * person's decision. Built here, never in `resources.toolProviders`: subagents are handed
   * that list and must not be able to compact at all.
   */
  readonly provider: ToolProvider;
  /**
   * The `nax-memory` provider with the full-memory notice on its results (US-005). The parent
   * chat's own provider list applies it; `resources.toolProviders` — what a subagent session is
   * handed — stays unwrapped, so a subagent is never told how full its parent's index is and
   * never offered a tool it cannot call.
   */
  wrap(provider: ToolProvider): ToolProvider;
}

/** The two things a full index can have to say, once each, in the order they are reached. */
type NoticeLevel = "nearly" | "past-cap";

/** An applied outcome, as the one arm of the union that carries counts. */
type AppliedOutcome = Extract<MemoryCompactOutcome, { kind: "applied" }>;

/** The index as the whole percent every memory surface speaks in. */
function percent(fill: number): number {
  return Math.round(fill * 100);
}

/**
 * What a rendered index announces, or nothing when it is well under its cap.
 *
 * Entries the caps left out are the stronger fact and are read first: an index already dropping
 * notes is past its cap whatever its ratios say, and `memoryNearlyFull` answers true for it too.
 */
function noticeLevel(index: RenderedMemoryIndex, memory: MemoryConfig): NoticeLevel | undefined {
  if (index.omitted > 0) return "past-cap";
  return memoryNearlyFull(index, memory) ? "nearly" : undefined;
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
 * The model the tool call named: absent when it named none, and a refusal when it named
 * something that is not a usable model id. A whitespace-only value is blank, not a model.
 */
type NamedModel = { readonly ok: true; readonly model?: string } | { readonly ok: false };

function modelOf(input: Record<string, unknown>): NamedModel {
  const value = input.model;
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || value.trim() === "") return { ok: false };
  return { ok: true, model: value };
}

/** Whether a report is the one failure worth an `isError`: the compaction threw, nothing decided it. */
function failed(report: ChatCompactReport): boolean {
  return report.kind === "not-applied" && report.line.startsWith(FAILED_PREFIX);
}

/**
 * The `compact` tool: ask for a compaction, and answer with the line it reports.
 *
 * The approval is always the card, never `"given"`: this tool *is* the agent raising a
 * compaction in a conversation nobody asked it for, so the person still has to say yes. A
 * compaction that threw is the only answer marked `isError` — a decline, a busy or a "nothing
 * to compact" is an outcome the model should read, say out loud if it helps, and carry on from.
 *
 * The model is checked before the compaction for the same reason the schema states it: a
 * number or a blank string is a value the model can correct, and answering it costs nothing.
 *
 * @param compact - The factory's own `compactMemory`: one compaction, guarded and reported
 */
export function createMemoryCompactTool(
  compact: (input: ChatCompactInput) => Promise<ChatCompactReport>,
): ProviderTool {
  return {
    localName: "compact",
    description: MEMORY_COMPACT_TOOL_DESCRIPTION,
    inputSchema: COMPACT_SCHEMA,
    async run(input, ctx): Promise<ToolResult> {
      const model = modelOf(input);
      if (!model.ok) return { isError: true, content: MODEL_REFUSAL };
      const report = await compact({
        ...(model.model === undefined ? {} : { model: model.model }),
        approval: "card",
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      });
      return { isError: failed(report), content: report.line };
    },
  };
}

/**
 * The parent chat's compaction provider: one tool, and the instructions that say when it may
 * be called. It attaches at the stages a chat session resolves providers at and nowhere else,
 * so `nax run` never holds the tool.
 *
 * @param compact - The factory's own `compactMemory`
 */
export function createMemoryCompactProvider(
  compact: (input: ChatCompactInput) => Promise<ChatCompactReport>,
): ToolProvider {
  return {
    id: PROVIDER_ID,
    kind: "static",
    stages: CHAT_STAGES,
    instructions: async () => buildMemoryCompactToolInstructions(),
    tools: async () => [createMemoryCompactTool(compact)],
  };
}

/** What the chat host's own composition needs to build its compaction (US-004). */
export interface ChatHostCompactInput {
  /** The host's composition input: its config, repository, logger and resources are all read. */
  readonly deps: Pick<ChatHostDeps, "config" | "repoRoot" | "logger" | "resources">;
  /** The host's ask controller: the card the tool shows is the chat's own card. */
  readonly asks: Pick<ChatAskController, "requestHostChoice">;
  /** The live handle, read at each call; `undefined` before the first session opens. */
  readonly handle: () => ChatSessionHandle | undefined;
}

/**
 * The chat host's own compaction, or nothing when the chat has no memory host.
 *
 * Built from the host's composition rather than from `resources`, which is the whole point:
 * `resources.toolProviders` is what a subagent session is handed, so a provider living there
 * would let a subagent compact its parent's memory. The two getters read the live handle
 * instead of a snapshot, because every open, resume and switch replaces it.
 *
 * @param input.deps - The host's composition input, read for the memory host only
 */
export function chatHostCompact(input: ChatHostCompactInput): HostMemoryCompact | undefined {
  const memory = input.deps.resources?.memory;
  if (memory === undefined) return undefined;
  return _hostMemoryCompactDeps.createHostMemoryCompact({
    config: input.deps.config,
    repoRoot: input.deps.repoRoot,
    memory,
    asks: input.asks,
    currentModel: () => input.handle()?.meta.model ?? "",
    sessionId: () => input.handle()?.meta.sessionId ?? "",
    logger: input.deps.logger,
  });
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
  /** True once this conversation has been told its index is nearly full. */
  let announcedNearly = false;
  /** True once this conversation has been told its index is past its cap. */
  let announcedPastCap = false;
  /**
   * The levels a call in this factory is announcing right now.
   *
   * A tool's result is settled by an `await` in the wrapper, so two calls can both find a level
   * due before either records it. The claim is what closes that window, and it is released again
   * when a notice could not be built — a level nobody was told about is still owed.
   */
  const announcing = new Set<NoticeLevel>();
  /** The last session id this factory saw, which is what makes `sessionChanged` a change. */
  let lastSession = input.sessionId();

  /** Whether this conversation still has to hear about `level`. */
  function due(level: NoticeLevel): boolean {
    return level === "past-cap" ? !announcedPastCap : !announcedNearly;
  }

  /** Record that the conversation has now been told `level`; past-cap settles `nearly` too. */
  function announced(level: NoticeLevel): void {
    announcedNearly = true;
    if (level === "past-cap") announcedPastCap = true;
  }

  /**
   * Whether there is nothing more to say in this conversation: both levels announced, or the
   * person declined. Read before the index is, so a settled conversation costs no host read.
   */
  function settled(): boolean {
    return declinedHere || (announcedNearly && announcedPastCap);
  }

  /**
   * Take the right to announce `level`, or answer that someone already has it.
   *
   * Synchronous on purpose, and re-checking `settled()`: a wrapped tool awaits its own reads, so
   * two overlapping calls can both find a level due, and a compaction can be declined between one
   * of them reading the index and appending the line. Deciding and taking the claim in one turn
   * with no `await` in between is what makes "once per conversation" hold for calls that overlap,
   * not only for calls made one after another.
   */
  function claim(level: NoticeLevel): boolean {
    if (settled() || !due(level) || announcing.has(level)) return false;
    announcing.add(level);
    return true;
  }

  /**
   * One tool result with the one notice this conversation still owes, when one is due.
   *
   * Only a result the tool itself succeeded at carries a notice: an `isError` answer is the
   * session's own problem to act on, and a line about the index beside it would be noise about
   * something else. A host that cannot read its index costs the result nothing — the tool
   * answered, and one `warn` says the notice did not, and the level stays owed.
   */
  async function noticed(result: ToolResult): Promise<ToolResult> {
    if (result.isError === true || settled()) return result;
    let claimed: NoticeLevel | undefined;
    try {
      const index = await input.memory.renderIndex();
      const level = noticeLevel(index, memory);
      if (level === undefined || !claim(level)) return result;
      claimed = level;
      // Read only now: a conversation that has already heard everything pays for no count.
      const notes = (await input.memory.notes("project")).length;
      const line = buildMemoryFullNotice({
        project,
        fill: percent(memoryIndexFill(index, memory.indexBytes)),
        notes,
        omitted: index.omitted,
      });
      announced(level);
      return { ...result, content: `${result.content}\n${line}` };
    } catch (error) {
      input.logger.warn(STAGE, "memory full notice not added", { error: errorMessage(error) });
      return result;
    } finally {
      // Once announced the level is no longer due; when the notice threw, releasing the claim is
      // what hands the level back to the next call.
      if (claimed !== undefined) announcing.delete(claimed);
    }
  }

  /**
   * The `nax-memory` provider with the notice on its results, and nothing else changed: the same
   * id, the same tools under the same names, the same schemas, descriptions, `summaryFields`,
   * `readOnly` and `cancelGraceMs`, and the provider's own instructions. Only `run` is wrapped,
   * so an adapter that reads any of those — an approval line, a read-only hint, a cancel grace —
   * reads exactly what it read before.
   *
   * @param provider - The parent chat's `nax-memory` provider, as the resources built it
   */
  function wrap(provider: ToolProvider): ToolProvider {
    return {
      ...provider,
      tools: async (workdir: string) =>
        (await provider.tools(workdir)).map((tool) => ({
          ...tool,
          run: async (toolInput: Record<string, unknown>, ctx: ToolRunContext) =>
            noticed(await tool.run(toolInput, ctx)),
        })),
    };
  }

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
      tool: PROVIDER_ID,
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
    if (outcome.kind === "applied") {
      // The compaction this conversation was told about: it starts its count again, so a later
      // index that fills up is announced afresh.
      announcedNearly = false;
      announcedPastCap = false;
      return { kind: "applied", line: appliedLine(outcome) };
    }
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

  /**
   * One compaction as a chat surface sees it: one at a time, and reported as one line. The
   * provider's tool calls this same function, so a card answered by the person, a `/memory
   * compact` the person typed and the agent's own request all run the one guarded path.
   */
  async function compactMemory(request: ChatCompactInput): Promise<ChatCompactReport> {
    if (running) return { kind: "busy", line: BUSY_LINE };
    running = true;
    try {
      return await run(request);
    } finally {
      running = false;
    }
  }

  return {
    compactMemory,
    declined: () => declinedHere,
    sessionChanged(id: string): void {
      if (id === lastSession) return;
      lastSession = id;
      declinedHere = false;
      announcedNearly = false;
      announcedPastCap = false;
    },
    provider: createMemoryCompactProvider(compactMemory),
    wrap,
  };
}
