/**
 * The todo panel's state: the latest checklist the session reported. Presentation only —
 * nothing here goes back to the model or changes the session's own `todos()`.
 *
 * The panel is drawn as a panel, not as transcript text: its header is muted and every
 * row is a styled line, so the screen shows a framed header over indented items.
 */
import type { SessionEvent, TodoItem } from "@nathapp/nax-agent";
import { todoPanelLines } from "./layout-todo";
import type { StyledLine } from "./styled-line";
import type { ChatTheme } from "./theme";

/** The panel's rows for `maxRows`, drawn with the theme's glyphs and a muted header. */
export function todoPanelRows(
  list: readonly TodoItem[] | undefined,
  maxRows: number,
  width: number,
  theme: ChatTheme,
): readonly StyledLine[] {
  const { check, ellipsis, todoActive, todoPending, rule } = theme.glyphs;
  const rows = todoPanelLines(list, {
    maxRows,
    width,
    glyphs: { done: check, more: ellipsis, active: todoActive, pending: todoPending, rule },
  });
  return rows.map((text, index) => (index === 0 ? [{ text, color: "muted" }] : [{ text }]));
}

/**
 * A `todo_list` event replaces the list (empty clears it); a `turn_start` drops a list whose
 * items are all completed; every other event, a cancelled or failed `turn_end` included,
 * leaves it as it is.
 */
export function reduceTodoPanel(
  state: readonly TodoItem[] | undefined,
  event: SessionEvent,
): readonly TodoItem[] | undefined {
  if (event.type === "todo_list") return event.items.length === 0 ? undefined : event.items;
  if (event.type === "turn_start" && state?.every((item) => item.status === "completed")) return undefined;
  return state;
}
