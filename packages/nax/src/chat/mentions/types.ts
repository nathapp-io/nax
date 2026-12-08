/**
 * Mention vocabulary for nax chat. The record/status model, the token shape and the limits that
 * bound attached content are host-neutral, so they live in `@nathapp/nax-agent/mcp` and are
 * re-exported here under the names this package already imports.
 *
 * What stays defined here is the file-shaped half: how much a mention may read, the binary probe,
 * how long the picker's index is reused, and the picker's own row types. Those bound nax's
 * `@path` branch alone, and moving them would push a host's read ceilings into a shared package.
 *
 * The limits are fixed by design (user-confirmed defaults), not config: they bound content size
 * and cache age, never a timeout.
 */
export type {
  ExpandedMentions,
  MentionRecord,
  MentionStatus,
  MentionToken,
  ParsedMentionMessage,
} from "@nathapp/nax-agent/mcp";
export {
  MENTION_FILE_MAX_CHARS,
  MENTION_REFUSAL_PREFIX,
  MENTION_TOTAL_MAX_CHARS,
  MENTION_TRAILING_PUNCTUATION,
} from "@nathapp/nax-agent/mcp";

/** One row of the mention picker's file list; folder paths end with "/". */
export interface MentionFileRow {
  readonly path: string;
  readonly folder: boolean;
}

/** The picker's file list, flagged with whether git produced it. */
export interface MentionFileList {
  readonly git: boolean;
  readonly rows: readonly MentionFileRow[];
}

/** A lazily refreshed file list for the mention picker. */
export interface MentionFileIndex {
  get(): Promise<MentionFileList>;
}

/** Largest file a mention may read at all, in bytes. */
export const MENTION_READ_MAX_BYTES = 8 * 1024 * 1024;
/** How many leading bytes are probed for a NUL byte to classify a file as binary. */
export const MENTION_BINARY_PROBE_BYTES = 8_000;
/** How long the picker's file index may be reused, in milliseconds. */
export const MENTION_FILE_INDEX_MAX_AGE_MS = 5_000;
