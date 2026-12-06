/**
 * Agent cards — the rows a finished `nax-agents__run` card shows of the subagent's answer
 * (chat-transcript-readability US-005).
 *
 * A run's answer is its tool result, and the card never drew it: collapsed the card said only
 * `Done (N tool uses · span)`, and expanded it listed the child calls instead, so a reviewer's
 * report — one stored answer held 2092 characters — was reachable only by reading the session
 * file. The answer is now the card's own rows: the first `AGENT_ANSWER_PREVIEW_LINES` non-blank
 * lines while collapsed, each clipped to one row with the rest counted, and every line once
 * expanded. It is drawn as raw text, not as Markdown: a subagent's answer is data the reader
 * asked to see, and rendering it would wrap, colour and re-flow it.
 *
 * The lines are `contentLines`' — inner blank lines, a paragraph break in the answer, are kept,
 * but the result's trailing blank lines are not: a stored answer ends with one as often as not
 * (`…\n\n`), and an indent-only row under the card is the defect `tool-card.ts` `textLines`
 * fixes for every other result. No card draws a result's trailing blank lines.
 *
 * The result is read as the marker-free body of `result-truncation.ts`, so a result nax-agent
 * cut short ends with that module's one truncation row. A blank answer adds no rows at all,
 * and a blank window still ends with the truncation row when the result was cut short.
 *
 * A leaf module for the import graph: it takes `CardLine` from `tool-card.ts` as a type only,
 * and imports values from leaf modules (`card-text.ts`, `result-truncation.ts`) so the card
 * model can use it without joining an import cycle.
 */
import { contentLines } from "./card-text";
import { filledPreviewCap, splitTruncationMarker, type TruncationMarker, truncationRow } from "./result-truncation";
import type { CardLine } from "./tool-card";

/** How many of the answer's non-blank lines a collapsed agent card shows. */
export const AGENT_ANSWER_PREVIEW_LINES = 3;

/** The answer rows an agent card draws, and how many answer lines the collapse withholds. */
export interface AgentAnswerRows {
  readonly shown: readonly CardLine[];
  /** The non-blank answer lines a collapse leaves out; 0 when expanded or nothing is withheld. */
  readonly hiddenLines: number;
}

function muted(text: string): CardLine {
  return { text, tone: "muted" };
}

function plain(text: string): CardLine {
  return { text, tone: "plain" };
}

/** A collapsed row: plain, and one row whatever its length until the card is expanded. */
function collapsed(text: string): CardLine {
  return { text, tone: "plain", clip: true };
}

/** Whether a line carries anything: a blank one is a paragraph break in the answer, not content. */
function hasContent(line: string): boolean {
  return line.trim() !== "";
}

/** Whether nax-agent cut the result short: a marker line, or a preview that filled the byte cap. */
function cutShort(preview: string, marker: TruncationMarker | undefined): boolean {
  return marker !== undefined || filledPreviewCap(preview);
}

/**
 * A finished agent card's answer rows. Collapsed it shows the first `AGENT_ANSWER_PREVIEW_LINES`
 * non-blank lines of the answer, each a clipped row, and reports how many non-blank lines the
 * collapse left out; expanded it shows every line of the answer, inner blank lines included and
 * trailing blank lines dropped, unclipped. An empty or blank answer adds no rows. Either way a
 * result that was cut short ends with the truncation row, which is the card's own words and is
 * never counted as a withheld answer line.
 */
export function agentAnswerRows(preview: string | undefined, expanded: boolean): AgentAnswerRows {
  const text = preview ?? "";
  const split = splitTruncationMarker(text);
  const lines = contentLines(split.body);
  const tail = cutShort(text, split.marker) ? [muted(truncationRow(split.marker))] : [];
  if (!lines.some(hasContent)) return { shown: tail, hiddenLines: 0 };
  if (expanded) return { shown: [...lines.map(plain), ...tail], hiddenLines: 0 };
  const answer = lines.filter(hasContent);
  const shown = answer.slice(0, AGENT_ANSWER_PREVIEW_LINES);
  return { shown: [...shown.map(collapsed), ...tail], hiddenLines: answer.length - shown.length };
}
