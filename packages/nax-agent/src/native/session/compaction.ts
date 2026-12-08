/**
 * Context compaction for the native turn loop.
 *
 * Pure functions only: no file I/O, no model calls, no clock. turn-loop.ts owns
 * the orchestration and the one model call. Keeping this half pure is what makes
 * the cut-point rules testable directly rather than only end to end.
 *
 * See docs/superpowers/specs/2026-09-04-native-context-compaction-design.md.
 */

import type { ConversationMessage, ImageAttachment } from "@nathapp/nax-ai";
import { IMAGE_TOKEN_ESTIMATE } from "#src/session/image-input";
import type { AdapterInteractionResponse } from "#src/session/interaction-handler";

/**
 * The transcript message nax stores: nax-ai's ConversationMessage widened with
 * the coding-tool denial marker (ADR-029 s5). The marker is structural data the
 * model must be able to act on — dropping it because the wire type does not
 * know it yet is exactly the defect this widening exists to prevent.
 *
 * Lives here rather than in turn-loop.ts because both modules need it and this
 * is the one without a dependency on the other.
 */
export type TranscriptMessage =
  | ConversationMessage
  | {
      readonly role: "tool-result";
      readonly toolCallId: string;
      readonly content: string;
      /** Host-authored nudge boundary in UTF-16 code units, retained on disk. */
      readonly nudgePrefixLength?: number;
      readonly isError?: boolean;
      readonly denied?: AdapterInteractionResponse["denied"];
      /** Images the tool produced (US-002), mirroring the nax-ai arm above. */
      readonly images?: readonly ImageAttachment[];
    };

/** Compaction settings after config resolution. Reaches the adapter as a primitive. */
export interface ResolvedCompaction {
  readonly enabled: boolean;
  readonly compactAtPercent: number;
  readonly keepRecentPercent: number;
  /**
   * Absolute trigger, in tokens, that overrides the percentage when it is
   * lower. Optional with no default: absent (or 0) means the percent rule
   * alone, which is what every pre-existing session and config gets.
   */
  readonly compactAtTokens?: number;
}

/** A reply needs room whatever the window is. */
const MIN_HEADROOM_TOKENS = 4096;
/** ...but never take a quarter of a small window for headroom. */
const MAX_HEADROOM_FRACTION = 0.25;
const CHARS_PER_TOKEN = 4;

/**
 * Per-image token estimate. Dimensioned images cost their area at 750 pixels
 * per token, capped by the flat estimate; everything else costs the flat one.
 * One helper, so a tool result (US-002) is priced exactly as a user prompt is.
 */
function imageTokens(images: readonly ImageAttachment[] | undefined): number {
  let tokens = 0;
  for (const image of images ?? []) {
    tokens +=
      image.width !== undefined && image.height !== undefined
        ? Math.min(IMAGE_TOKEN_ESTIMATE, Math.ceil((image.width * image.height) / 750))
        : IMAGE_TOKEN_ESTIMATE;
  }
  return tokens;
}

/**
 * Characters over four. Deliberately crude and deliberately high: over-estimating
 * compacts slightly early, under-estimating overflows.
 */
export function estimateTokens(message: TranscriptMessage): number {
  let chars = 0;
  let images: readonly ImageAttachment[] | undefined;
  switch (message.role) {
    case "user":
      chars = message.content.length;
      images = message.images;
      break;
    case "assistant":
      chars = message.content.length;
      for (const block of message.thinking ?? []) chars += block.text.length;
      for (const call of message.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.input).length;
      break;
    case "tool-result":
      chars = message.content.length;
      images = message.images;
      break;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + imageTokens(images);
}

/**
 * Anchor on truth, guess only the tail.
 *
 * `lastUsage.promptTokens` is every token the provider counted for the prompt
 * up to and including `anchorIndex` — uncached input plus cache reads plus
 * cache writes (see `inputClassTokens`). It is deliberately not just the
 * uncached input: under prompt caching the cached prefix is reported
 * separately, and anchoring on that one field reads a 71k-token context as
 * ~16 and silently disables compaction (nax#1852).
 *
 * With no anchor every message is estimated, which is the case the reactive
 * backstop exists to cover.
 */
export function estimateContextTokens(
  messages: readonly TranscriptMessage[],
  lastUsage?: { readonly promptTokens: number },
  anchorIndex?: number,
): number {
  if (lastUsage === undefined || anchorIndex === undefined) {
    return messages.reduce((sum, m) => sum + estimateTokens(m), 0);
  }
  let trailing = 0;
  for (let i = anchorIndex + 1; i < messages.length; i++) trailing += estimateTokens(messages[i] as TranscriptMessage);
  return lastUsage.promptTokens + trailing;
}

/**
 * The percentage rule on its own: the percentage governs; the floor only takes
 * over when a percentage of the window would leave too little room for a reply.
 * Both constants are a safety rail against a window smaller than the defaults
 * assume, not tuning knobs — which is why they are not config.
 */
function percentThreshold(window: number, cfg: ResolvedCompaction): number {
  const headroom = Math.min(MIN_HEADROOM_TOKENS, Math.floor(window * MAX_HEADROOM_FRACTION));
  return Math.min(Math.floor(window * (cfg.compactAtPercent / 100)), window - headroom);
}

/** The configured absolute cap, when there is one: absent and 0 both mean "off". */
function tokenCap(cfg: ResolvedCompaction): number | undefined {
  return cfg.compactAtTokens !== undefined && cfg.compactAtTokens > 0 ? cfg.compactAtTokens : undefined;
}

/**
 * The percent rule, lowered by an absolute token cap when the cap is set and
 * smaller. The cap exists for large windows, where a percentage of the window
 * is far more context than a new turn should ever pay a cache write for.
 */
export function compactionThreshold(window: number, cfg: ResolvedCompaction): number {
  const threshold = percentThreshold(window, cfg);
  const cap = tokenCap(cfg);
  return cap === undefined ? threshold : Math.min(threshold, cap);
}

export function shouldCompact(tokens: number, window: number, cfg: ResolvedCompaction): boolean {
  return cfg.enabled && tokens > compactionThreshold(window, cfg);
}

/**
 * How much recent conversation survives verbatim, in tokens.
 * `aggressive` halves it — the reactive backstop's only difference.
 *
 * Scaled to whichever trigger WINS. When the cap lowered the threshold, the
 * budget is the keep fraction of the cap, so it stays below the trigger it
 * pairs with; otherwise it is the keep fraction of the window, as before. The
 * schema's `keepRecentPercent <= compactAtPercent - 20` is what makes the
 * cap-scaled budget always smaller than the cap.
 */
export function keepBudget(window: number, cfg: ResolvedCompaction, aggressive = false): number {
  const cap = tokenCap(cfg);
  const capped = cap !== undefined && cap < percentThreshold(window, cfg);
  const budget = capped
    ? Math.floor((cap * cfg.keepRecentPercent) / cfg.compactAtPercent)
    : Math.floor(window * (cfg.keepRecentPercent / 100));
  return aggressive ? Math.floor(budget / 2) : budget;
}

/**
 * Marks the summary message. The summary carries no marker FIELD: transcript
 * messages reach nax-ai structurally, so an extra property would travel to the
 * wire (the existing `denied` marker already does). Position plus this prefix
 * is how a later compaction finds the summary it must replace.
 */
export const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>\n";

/** Index of the pinned first message; never summarized, never dropped. */
const PIN_INDEX = 0;
/** Where the summary sits once written. */
const SUMMARY_INDEX = 1;

/** One summary message. The single place its shape is built, so both appliers agree. */
export function summaryMessage(summary: string): TranscriptMessage {
  return { role: "user", content: COMPACTION_SUMMARY_PREFIX + summary + COMPACTION_SUMMARY_SUFFIX };
}

/** True when `message` is one this module wrote as a summary. */
function isSummaryMessage(message: TranscriptMessage | undefined): message is TranscriptMessage {
  return message?.role === "user" && message.content.startsWith(COMPACTION_SUMMARY_PREFIX);
}

/**
 * Valid cut points are user or assistant messages, NEVER a tool-result.
 *
 * That one rule carries both hard constraints: a tool-result can never become
 * the first kept message (orphaning it from its tool_use, which the provider
 * rejects), and cuts land between messages rather than inside an assistant
 * message, so a kept thinking block keeps its exact text and signature.
 */
function isValidCut(message: TranscriptMessage): boolean {
  return message.role === "user" || message.role === "assistant";
}

/**
 * Walk backwards accumulating estimated size; once `keepTokens` is reached, take
 * the nearest valid cut at or after that point.
 *
 * Two passes on purpose. A single backwards pass that remembers the last valid
 * index it saw returns `messages.length` whenever trailing tool-results consume
 * the whole budget before any valid cut appears — an out-of-range index the
 * caller then dereferences. Collecting the valid cuts first makes "the nearest
 * cut at or after i" answerable without that hole, and `cuts[0]` is the honest
 * default: keep everything, which `prepareCompaction` reads as "no plan".
 */
export function findCutPoint(messages: readonly TranscriptMessage[], startIndex: number, keepTokens: number): number {
  const cuts: number[] = [];
  for (let i = startIndex; i < messages.length; i++) {
    if (isValidCut(messages[i] as TranscriptMessage)) cuts.push(i);
  }
  if (cuts.length === 0) return messages.length;

  let candidate = cuts[0] as number;
  let accumulated = 0;
  for (let i = messages.length - 1; i >= startIndex; i--) {
    accumulated += estimateTokens(messages[i] as TranscriptMessage);
    if (accumulated >= keepTokens) {
      const at = cuts.find((c) => c >= i);
      if (at !== undefined) candidate = at;
      break;
    }
  }
  return candidate;
}

export interface CompactionPlan {
  readonly cutIndex: number;
  readonly toSummarize: readonly TranscriptMessage[];
  readonly previousSummary?: string;
}

/** A summary already in the transcript: its text and the index it sits at. */
interface PreviousSummary {
  readonly text: string;
  readonly index: number;
}

/**
 * Reads a previous summary out of the transcript.
 *
 * Two positions are possible. An automatic compaction pins messages[0] and
 * writes the summary at `SUMMARY_INDEX`; a MANUAL compaction leaves no task
 * prompt to pin, so its summary sits at `PIN_INDEX` (US-002 AC-2). Both are read
 * so a second compaction MERGES instead of silently dropping the earlier
 * summary — the alternative was a manual compaction quietly losing the only
 * record of the work it shed. Newest first: after an automatic compaction on a
 * manual one, the summary further in is the merged, newer text.
 */
function readPreviousSummary(messages: readonly TranscriptMessage[]): PreviousSummary | undefined {
  for (const index of [SUMMARY_INDEX, PIN_INDEX]) {
    const candidate = messages[index];
    if (isSummaryMessage(candidate)) {
      return {
        text: candidate.content.slice(COMPACTION_SUMMARY_PREFIX.length, -COMPACTION_SUMMARY_SUFFIX.length),
        index,
      };
    }
  }
  return undefined;
}

export interface CompactionOptions {
  /**
   * Keep `messages[0]` out of the span and in place (the default), which is what
   * an automatic compaction does: the run's task prompt survives every compaction
   * byte-identical (design §Pinning). A MANUAL compaction passes `false` — its
   * summary takes that position (US-002 AC-2) — and must then summarize the
   * opening message, or its requirements and images reach neither the summarizer
   * nor the compacted transcript. `false` starts the span at the opening message
   * even when an automatic summary sits right behind it at index 1.
   */
  readonly pinFirstMessage?: boolean;
}

/**
 * Where the span to summarize begins.
 *
 * A PINNED transcript (the automatic path) starts after `messages[0]`, or after
 * any summary already in it — that summary is merged, not re-summarized.
 *
 * An UNPINNED one (manual compaction) starts at `messages[0]` whatever else the
 * transcript holds. Its summary takes the pin's position, so the opening message
 * is being replaced rather than kept, and starting anywhere later would discard
 * it — requirements, constraints and images included — without summarizing it.
 * That case is real: after an automatic compaction the opening message is still
 * at index 0 with the automatic summary right behind it at index 1.
 */
function spanStartFor(previous: PreviousSummary | undefined, options: CompactionOptions): number {
  if (options.pinFirstMessage === false) return PIN_INDEX;
  return previous !== undefined ? previous.index + 1 : PIN_INDEX + 1;
}

/**
 * The messages the summarizer is handed: `[spanStart, cutIndex)` without the
 * summary that `previousSummary` already carries, so a merge pays once for that
 * text (as the merge instruction) instead of twice.
 */
function spanOf(
  messages: readonly TranscriptMessage[],
  spanStart: number,
  cutIndex: number,
  previous: PreviousSummary | undefined,
): readonly TranscriptMessage[] {
  const span = messages.slice(spanStart, cutIndex);
  if (previous === undefined || previous.index < spanStart) return span;
  return span.filter((_message, offset) => spanStart + offset !== previous.index);
}

export function prepareCompaction(
  messages: readonly TranscriptMessage[],
  keepTokens: number,
  options: CompactionOptions = {},
): CompactionPlan | undefined {
  const previous = readPreviousSummary(messages);
  // Everything from here is fair game; the pin, and any existing summary, are not.
  const spanStart = spanStartFor(previous, options);
  const cut = findCutPoint(messages, spanStart, keepTokens);
  // Nothing to drop: the whole history fits the keep budget, so the cut is where
  // the span starts and there is no plan (nax#1842). Checked on the RAW cut,
  // before the clamp below — clamping first would turn "everything fits" into a
  // paid compaction of the opening message (AC-5/AC-6).
  if (cut <= spanStart) return undefined;
  // The kept window never starts at or before a summary that is being merged:
  // its content already travels as `previousSummary`, and keeping it as well
  // would leave two summaries in the transcript (the "merged, not stacked"
  // rule). Reachable only when nothing is pinned — the manual path, whose span
  // can now begin before that summary.
  const cutIndex = previous !== undefined ? Math.max(cut, previous.index + 1) : cut;
  const toSummarize = spanOf(messages, spanStart, cutIndex, previous);
  // An empty span is "nothing to do" whether or not a summary already exists
  // (nax#1842). A merge plan is still returnable — that needs `previousSummary`
  // AND new content. With an empty span there is nothing to fold in:
  // summarize() would be paid to re-summarize the previous summary alone and
  // applyCompaction would rebuild an array no smaller than the one it replaced,
  // once per round trip for the rest of the turn. Measured on the span itself
  // because excluding a summary from it can empty a range that was not empty.
  if (toSummarize.length === 0) return undefined;
  return {
    cutIndex,
    toSummarize,
    ...(previous !== undefined ? { previousSummary: previous.text } : {}),
  };
}

export function applyCompaction(
  messages: readonly TranscriptMessage[],
  plan: CompactionPlan,
  summary: string,
): TranscriptMessage[] {
  // A summary AT the pin is one this session already compacted into — a manual
  // compaction writes it there (applyManualCompaction), because that path has no
  // task prompt worth pinning. Keeping it as the pin would stack two summaries,
  // the older one out of reach of the merge rule above and so never removable;
  // the new summary replaces it instead (US-002).
  const pin = isSummaryMessage(messages[PIN_INDEX]) ? [] : [messages[PIN_INDEX] as TranscriptMessage];
  return [...pin, summaryMessage(summary), ...messages.slice(plan.cutIndex)];
}
