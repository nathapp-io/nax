/**
 * Every ask card's title row, and the countdown that joins it.
 *
 * A card used to spend a whole row on `expires in 9:59`. It spends none while its title fits
 * one row and the title, two blank columns and the label fit the card's width: the countdown
 * sits at the right end of the title row instead, blank columns filling the space between, and
 * the card draws no countdown row at all. What the title row is depends on the card — a
 * subagent's `[agent name]` tag and the ` · outside the sandbox` suffix are part of it, both
 * already carried by the model's title spans — so the caller hands over the *drawn* row and
 * gets back the two pieces it must place.
 *
 * The fallback is deliberately the old drawing, unchanged: a title that wraps, or one so wide
 * the label cannot follow it, keeps the countdown's own row(s) — the same `countdownRows` the
 * cards have always drawn, so a narrow card still wraps the label and still counts the rows it
 * wraps to. Nothing here decides where those rows go; an approval keeps them with its options
 * and a free-text card puts them above its answer box, which is why this module returns them
 * rather than drawing them.
 *
 * It sits beside the cards for the reason `countdown.ts` does: the framed card in `AskCard.tsx`
 * and the choice card in `choice-question-layout.ts` both need it, and neither may import the
 * other.
 */
import { countdownLabel, countdownRows } from "./countdown";
import { type LayoutContext, prefixedLine, SPACE, styled } from "./layout-lines";
import { displayWidth, type Span, type StyledLine } from "./styled-line";
import { spansWidth } from "./wrap";

/**
 * The blank columns that separate a title from its countdown at the very least. It is why the
 * two read as two things rather than as one long title, so a width that leaves fewer keeps the
 * countdown on its own row.
 */
const MIN_COUNTDOWN_GAP = 2;

/** Everything a title row depends on but the title's own spans. */
export interface AskCardTitleOptions {
  /** The ask's expiry, as the session reported it. */
  readonly expiresAt: string;
  /** The clock the countdown is read at. */
  readonly nowMs: number;
  /** The card's width and theme. */
  readonly context: LayoutContext;
}

/** A card's title, and the countdown rows it could not carry. */
export interface AskCardTitle {
  /** The title's rows — one row with the countdown on its right end when it joined. */
  readonly title: readonly StyledLine[];
  /**
   * The countdown's own rows, empty when it joined the title. A card that draws them keeps them
   * where it has always kept them, so the label never lands somewhere the user cannot see it.
   */
  readonly countdown: readonly StyledLine[];
}

/** The blank columns that fill the space between a title of `used` columns and the label. */
function gapColumns(context: LayoutContext, used: number, label: string): number {
  return context.width - used - displayWidth(label);
}

/**
 * A card's title row, with the countdown on its right end when it fits.
 *
 * The joined row is exactly the card's width: the title, the blank columns that reach across it,
 * and the label in the colour it has always been drawn in — `warning` inside the last minute,
 * `muted` before it. The gap is at least `MIN_COUNTDOWN_GAP`, and a title that already wrapped
 * is never re-flowed to make room.
 */
export function askCardTitle(spans: readonly Span[], options: AskCardTitleOptions): AskCardTitle {
  const title = prefixedLine(spans, [], options.context);
  const countdown = (): readonly StyledLine[] => countdownRows(options.expiresAt, options.nowMs, options.context);
  const alone = title.length === 1 ? title[0] : undefined;
  if (alone === undefined) return { title, countdown: countdown() };
  const label = countdownLabel(options.expiresAt, options.nowMs);
  const gap = gapColumns(options.context, spansWidth(alone), label.text);
  if (gap < MIN_COUNTDOWN_GAP) return { title, countdown: countdown() };
  return {
    title: [[...alone, styled(SPACE.repeat(gap)), styled(label.text, { color: label.color })]],
    countdown: [],
  };
}
