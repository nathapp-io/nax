/**
 * The choice card's windows — the option list's, which keeps the cursor's option on screen,
 * and the review step's, which keeps whole questions together.
 *
 * A list is a list of **items**, not of rows: an option draws its label row and, when it has a
 * description, one more row under it, and the two are one item. A window edge never cuts
 * between them, so a description row is never drawn as the first row of a window without the
 * label it belongs to, and a label is never the last row of one with its description withheld.
 *
 * A window draws the items that fit and names what it refused with a `(n more above)` /
 * `(n more below)` marker row: the number it prints is the number of **options** the window
 * withheld, and those markers count against the budget like any other row. The review step is
 * the same window over one item per question, so every answer is reachable before the card is
 * submitted.
 *
 * Nothing here imports the layout: the rows are built by `choice-question-rows.ts`, windowed
 * here, and fitted to the card above them.
 */
import { MORE_ABOVE, MORE_BELOW, markerRow, ONE_MARKER_ROW } from "./choice-question-rows";
import type { LayoutContext } from "./layout-lines";
import type { StyledLine } from "./styled-line";

/** A window over a list of items: the rows it draws, and how many items it withheld. */
export interface RowWindow {
  readonly rows: readonly StyledLine[];
  readonly elided: number;
}

/** How many rows a list of items draws. */
export function groupRows(items: readonly StyledLine[][]): number {
  return items.reduce((sum, item) => sum + item.length, 0);
}

/** Where a window of `count` items starts so `cursor` sits as near its middle as it can. */
export function windowStart(total: number, count: number, cursor: number): number {
  const centred = cursor - Math.floor((count - 1) / 2);
  return Math.min(Math.max(centred, 0), Math.max(total - count, 0));
}

/**
 * The items a window of at most `budget` rows draws over `items`, keeping the cursor's item
 * whole and visible and naming the options it withheld. The widest window whose rows and
 * markers fit wins, so a card with room for one option and one marker draws exactly that
 * rather than a lone row.
 *
 * A budget too small for one whole item and its markers is the narrowest case there is: the
 * cursor's item is drawn whole when it fits on its own — the marker rows are the only thing
 * given up — and withheld with the rest of the list when it does not. No edge ever shows half
 * an item, because a label without its description is a row the card never means to draw.
 */
export function windowRows(
  items: readonly StyledLine[][],
  budget: number,
  cursor: number,
  context: LayoutContext,
): RowWindow {
  const total = items.length;
  if (total === 0) return { rows: [], elided: 0 };
  if (budget >= groupRows(items)) return { rows: items.flat(), elided: 0 };
  if (budget <= 0) return { rows: [], elided: total };
  for (let count = total; count >= 1; count -= 1) {
    const start = windowStart(total, count, cursor);
    const above = start;
    const below = total - start - count;
    const markers = (above > 0 ? ONE_MARKER_ROW : 0) + (below > 0 ? ONE_MARKER_ROW : 0);
    if (groupRows(items.slice(start, start + count)) + markers > budget) continue;
    return {
      rows: [
        ...(above > 0 ? [markerRow(above, MORE_ABOVE, context)] : []),
        ...items.slice(start, start + count).flat(),
        ...(below > 0 ? [markerRow(below, MORE_BELOW, context)] : []),
      ],
      elided: total - count,
    };
  }
  const own = items[Math.min(Math.max(cursor, 0), total - 1)] ?? [];
  if (own.length > budget) return { rows: [], elided: total };
  return { rows: [...own], elided: total - 1 };
}

/** A run of review groups, with a marker row naming the questions it withholds either side. */
export function reviewRun(
  groups: readonly StyledLine[][],
  from: number,
  to: number,
  context: LayoutContext,
): StyledLine[] {
  return [
    ...(from > 0 ? [markerRow(from, MORE_ABOVE, context)] : []),
    ...groups.slice(from, to + 1).flat(),
    ...(to < groups.length - 1 ? [markerRow(groups.length - 1 - to, MORE_BELOW, context)] : []),
  ];
}

/** How many rows a run of review groups draws, its marker rows included. */
export function reviewRunRows(
  groups: readonly StyledLine[][],
  from: number,
  to: number,
  context: LayoutContext,
): number {
  return reviewRun(groups, from, to, context).length;
}

/**
 * The widest run of review groups that fits `room`, grown outwards from the question the
 * pointer names so that question always stays in it.
 */
export function widenReview(
  groups: readonly StyledLine[][],
  room: number,
  at: number,
  context: LayoutContext,
): { readonly from: number; readonly to: number } {
  let from = at;
  let to = at;
  let grew = true;
  while (grew) {
    grew = false;
    if (to + 1 < groups.length && reviewRunRows(groups, from, to + 1, context) <= room) {
      to += 1;
      grew = true;
    } else if (from > 0 && reviewRunRows(groups, from - 1, to, context) <= room) {
      from -= 1;
      grew = true;
    }
  }
  return { from, to };
}

/**
 * The review list's window: whole questions around the one the pointer names, with a marker row
 * for the questions it withholds either side. A room too small for that question and both
 * markers keeps the question whole on its own; one too small for even that falls back to the
 * row window, which at least keeps the question's own rows on screen.
 */
export function reviewWindow(
  groups: readonly StyledLine[][],
  cursor: number,
  room: number,
  context: LayoutContext,
): RowWindow {
  const total = groupRows(groups);
  if (total <= room) return { rows: groups.flat(), elided: 0 };
  const at = Math.min(Math.max(cursor, 0), Math.max(groups.length - 1, 0));
  const own = groups[at] ?? [];
  if (reviewRunRows(groups, at, at, context) > room) {
    if (own.length <= room) return { rows: [...own], elided: total - own.length };
    return windowRows(groups, room, at, context);
  }
  const { from, to } = widenReview(groups, room, at, context);
  return { rows: reviewRun(groups, from, to, context), elided: total - groupRows(groups.slice(from, to + 1)) };
}
