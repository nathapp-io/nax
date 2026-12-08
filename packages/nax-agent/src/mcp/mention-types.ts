/**
 * Host-neutral mention vocabulary: the record/status model the message envelope carries, the
 * grammar's token shape, and the limits that bound attached content.
 *
 * The limits are fixed by design (user-confirmed defaults), not config: they bound content size,
 * never a timeout. The file-shaped vocabulary that stays in a host (read ceilings, binary probe,
 * picker rows) is deliberately absent here.
 */
import type { ImageAttachment } from "#src/cost/standard-types";

/** How a resolved mention travelled inside the message envelope. */
export type MentionStatus = "attached" | "cut" | "folder" | "image" | "path-only" | "refused";

/** One mentioned path and the content the host attached for it. */
export interface MentionRecord {
  /** The path as typed, without "@" or quotes. */
  readonly path: string;
  readonly status: MentionStatus;
  /** The short note the transcript shows beside the path, e.g. "12 lines". */
  readonly note: string;
  /** Attached text, cut prefix, or folder listing; "" for path-only and refused. */
  readonly body: string;
}

/** A textual `@path` occurrence in a typed message. */
export interface MentionToken {
  /** Index of the "@". */
  readonly start: number;
  /** Index just after the token. */
  readonly end: number;
  /** The path without "@" and without quotes. */
  readonly path: string;
  readonly quoted: boolean;
}

/** A sent message split back into the typed text and the records the host attached. */
export interface ParsedMentionMessage {
  /** What the user typed. */
  readonly text: string;
  readonly records: readonly MentionRecord[];
}

/** The expanded message a host sends, plus the records it carries. */
export interface ExpandedMentions {
  /** What the host sends. */
  readonly message: string;
  readonly records: readonly MentionRecord[];
  /** The mentioned images, in mention order; absent when a mention carried none. */
  readonly images?: readonly ImageAttachment[];
}

/** Largest body a single mention may attach, in characters. */
export const MENTION_FILE_MAX_CHARS = 100_000;
/** Largest sum of record bodies one message may carry, in characters. */
export const MENTION_TOTAL_MAX_CHARS = 400_000;
/**
 * What every refusal note opens with, whichever branch produced it: a file mention and a
 * resource mention word their refusal identically in the transcript.
 */
export const MENTION_REFUSAL_PREFIX = "not attached: ";
/**
 * Sentence punctuation an unquoted token picks up when it ends a sentence. Stripped from a file
 * path and from a resource uri alike, so a mentioned uri may be retried verbatim after a failure.
 */
export const MENTION_TRAILING_PUNCTUATION = /[.,;:!?)]+$/;
