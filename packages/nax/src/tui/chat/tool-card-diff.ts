/**
 * The line diff behind an Edit card.
 *
 * It lives beside `tool-card.ts` rather than inside it because the card model had reached the
 * 600-line source limit. It is a leaf module — its only import is `card-text.ts`, never
 * `tool-card.ts` — and `tool-card.ts` re-exports `diffLines` and `DiffLine`, so `ask-card.ts`,
 * `AskCard.tsx` and `layout.ts` keep the import they had.
 */
import { splitLines } from "./card-text";

/** One line of a diff: kept (` `), removed (`-`) or added (`+`). */
export interface DiffLine {
  readonly sign: "-" | "+" | " ";
  readonly text: string;
}

/** How many lines the two texts share at their start. */
function commonPrefixLength(oldLines: readonly string[], newLines: readonly string[]): number {
  let shared = 0;
  while (shared < oldLines.length && shared < newLines.length && oldLines[shared] === newLines[shared]) {
    shared += 1;
  }
  return shared;
}

/** How many lines the two texts share at their end, counting only what the prefix left over. */
function commonSuffixLength(oldLines: readonly string[], newLines: readonly string[], prefix: number): number {
  let shared = 0;
  while (
    shared < oldLines.length - prefix &&
    shared < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - shared] === newLines[newLines.length - 1 - shared]
  ) {
    shared += 1;
  }
  return shared;
}

function diffLine(sign: DiffLine["sign"], text: string): DiffLine {
  return { sign, text };
}

/**
 * A line diff of two texts: the lines they share at the start and at the end stay
 * context, and between them the old text's remaining lines (removed) precede the new
 * text's (added). Edit carries no start line, so the diff is the replacement text
 * against the text it replaced rather than a marked-up file.
 */
export function diffLines(oldText: string, newText: string): readonly DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const prefix = commonPrefixLength(oldLines, newLines);
  const suffix = commonSuffixLength(oldLines, newLines, prefix);
  const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
  const newChanged = newLines.slice(prefix, newLines.length - suffix);
  return [
    ...oldLines.slice(0, prefix).map((text) => diffLine(" ", text)),
    ...oldChanged.map((text) => diffLine("-", text)),
    ...newChanged.map((text) => diffLine("+", text)),
    ...oldLines.slice(oldLines.length - suffix).map((text) => diffLine(" ", text)),
  ];
}
