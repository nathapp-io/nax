/**
 * Error cards — the rows a failed tool card shows of the error output it captured
 * (chat-transcript-readability US-004).
 *
 * A failed card used to show only its first non-empty preview line, so a failed
 * `cat ledger.md` read `exit 1` while the cause it printed next — `cat: ledger.md: No such
 * file or directory` — was dropped, and nothing said more lines existed. So the card keeps
 * that first line in the danger tone, then previews the output under it: a bounded, clipped
 * run of the following non-blank lines while collapsed (with the rest counted, so the layout
 * can advertise ctrl+o), and every line — blank ones included — once expanded. Every tool
 * draws the same way, not only `Bash`.
 *
 * The result a card reads is the marker-free body of `result-truncation.ts`, and a result
 * nax-agent cut short ends with that module's one truncation row. Neither that row nor the
 * danger row is a line of the output, so neither is counted as withheld.
 *
 * A leaf module for the import graph: it takes `CardLine` from `tool-card.ts` as a type only,
 * and imports values from leaf modules (`card-text.ts`, `result-truncation.ts`) so the card
 * model can use it without joining an import cycle.
 */
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";
import { splitLines } from "./card-text";
import { splitTruncationMarker, type TruncationMarker, truncationRow } from "./result-truncation";
import type { CardLine } from "./tool-card";

/** How many of the error output's lines a collapsed card shows after its first one. */
export const ERROR_PREVIEW_LINES = 3;

/** What an error card says when its result holds no text at all. */
const FAILED = "failed";

/** The rows an error card draws, and how many of them the collapsed card withholds. */
export interface ErrorRows {
  readonly shown: readonly CardLine[];
  /** The non-blank output lines a collapse leaves out; 0 when expanded or nothing is withheld. */
  readonly hiddenLines: number;
}

function danger(text: string): CardLine {
  return { text, tone: "danger" };
}

function plain(text: string): CardLine {
  return { text, tone: "plain" };
}

function muted(text: string): CardLine {
  return { text, tone: "muted" };
}

/** Whether nax-agent cut the result short: a marker line, or a preview that filled the byte cap. */
function cutShort(preview: string, marker: TruncationMarker | undefined): boolean {
  return marker !== undefined || Buffer.byteLength(preview, "utf8") >= TOOL_RESULT_PREVIEW_BYTES;
}

/** Whether a line carries anything: a blank one is a paragraph break, not output. */
function hasContent(line: string): boolean {
  return line.trim() !== "";
}

/**
 * The lines after the danger row while the card is collapsed: the first `ERROR_PREVIEW_LINES`
 * non-blank output lines as clipped rows, and the count of the ones left out.
 */
function collapsedRows(following: readonly string[]): ErrorRows {
  const output = following.filter(hasContent);
  const shown = output.slice(0, ERROR_PREVIEW_LINES);
  return {
    shown: shown.map((text) => ({ text, tone: "plain", clip: true })),
    hiddenLines: output.length - shown.length,
  };
}

/**
 * An error card's rows: its first non-empty output line in the danger tone, then the rest of
 * the output — a bounded clipped preview while collapsed, every line including the blank ones
 * once expanded — and the truncation row when nax-agent cut the result short. The danger row
 * is the card's state, not output, and the truncation row is the card's own words, so neither
 * is counted in `hiddenLines`.
 */
export function errorRows(preview: string | undefined, expanded: boolean): ErrorRows {
  const text = preview ?? "";
  const split = splitTruncationMarker(text);
  const lines = splitLines(split.body);
  const first = lines.findIndex(hasContent);
  const head = first === -1 ? FAILED : (lines[first] ?? "").trim();
  const following = first === -1 ? [] : lines.slice(first + 1);
  const rows = expanded ? { shown: following.map(plain), hiddenLines: 0 } : collapsedRows(following);
  const tail = cutShort(text, split.marker) ? [muted(truncationRow(split.marker))] : [];
  return { shown: [danger(head), ...rows.shown, ...tail], hiddenLines: rows.hiddenLines };
}
