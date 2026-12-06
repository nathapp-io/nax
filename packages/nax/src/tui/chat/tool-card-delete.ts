/**
 * A Delete card's summary line.
 *
 * nax-agent's Delete result is written for the model, not for the transcript: it ends with
 * ` -- stage the removal by passing the same path to GitCommit`, and the card's one summary
 * row carried that instruction in full. A reader only needs `deleted <path>`; the result text
 * the model receives is untouched.
 *
 * This is a leaf module: its only import is `card-text.ts`, never `tool-card.ts`.
 */
import { firstNonEmptyLine } from "./card-text";

/** What nax-agent's Delete result puts between the deletion and the instruction the model needs. */
const STAGING_HINT_SEPARATOR = " -- ";

/**
 * A finished Delete card's summary: the first line of the result with content in it, cut at
 * the first ` -- ` — so `deleted a -- b -- c` reads `deleted a`. A line with no separator is
 * the summary whole, and a result with no content has none.
 */
export function deletedSummaryText(preview: string): string | undefined {
  const line = firstNonEmptyLine(preview);
  if (line === undefined) return undefined;
  const hint = line.indexOf(STAGING_HINT_SEPARATOR);
  return hint === -1 ? line : line.slice(0, hint);
}
