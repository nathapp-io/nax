/**
 * Where the pointer is on an ask card, and where a key moves it.
 *
 * The selection is approval state, not a drawing detail: Return resolves whatever the pointer is
 * on, so a card that opened on its first option meant a Return arriving before the person had
 * read the card granted the command. An approval therefore opens neutral — no option behind the
 * pointer — and grants nothing until the person moves to one, names its number, or uses a letter
 * shortcut. Escape still denies and the shortcuts still answer directly.
 *
 * A host choice is not a grant and keeps previewing its first option, which is why the starting
 * selection is asked for by kind rather than assumed here.
 *
 * A selection belongs to the ask it was made for: `AskPicked` carries the request id beside the
 * option, so a card that stays mounted across a replacement request — handed the next ask as a
 * prop rather than remounted by its `key` — cannot answer the new ask with the previous pointer.
 *
 * It sits beside the card for the reason `ask-card-title.ts` and `countdown.ts` do: the card's
 * decisions belong in modules of their own, so the component only draws what they decide.
 */

import type { AskCardModel } from "./ask-card";

/** The option the pointer is on: an index, or `undefined` while the card is neutral. */
export type AskSelection = number | undefined;

/** A selection, and the ask it was made for. */
export interface AskPicked {
  readonly requestId: string;
  /** The option chosen for that ask, or `undefined` while the card is still neutral. */
  readonly selected: AskSelection;
}

/**
 * The option a card of `kind` opens on: an approval on neither, so an unselected Return resolves
 * nothing; a host choice on its first option, which is not a grant, as it was before (US-004).
 */
function openingSelection(kind: AskCardModel["kind"]): AskSelection {
  return kind === "choice" ? 0 : undefined;
}

/** The selection a fresh card starts with — the ask's own id, and the option it opens on. */
export function startingSelection(requestId: string, kind: AskCardModel["kind"]): AskPicked {
  return { requestId, selected: openingSelection(kind) };
}

/** The option a selection names — neutral when it was made for another ask than the one on screen. */
export function selectionFor(picked: AskPicked, requestId: string, kind: AskCardModel["kind"]): AskSelection {
  return picked.requestId === requestId ? picked.selected : openingSelection(kind);
}

/**
 * Where a bare arrow moves the pointer. From neutral, down takes the first option and up the
 * last; from an option it steps one and stops at either end of the list rather than wrapping.
 */
export function steppedSelection(from: AskSelection, delta: -1 | 1, options: number): AskSelection {
  if (options === 0) return undefined;
  if (from === undefined) return delta > 0 ? 0 : options - 1;
  return delta > 0 ? Math.min(options - 1, from + 1) : Math.max(0, from - 1);
}
