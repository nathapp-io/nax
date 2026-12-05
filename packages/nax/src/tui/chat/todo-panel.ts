/**
 * The todo panel's state: the latest checklist the session reported. Presentation only —
 * nothing here goes back to the model or changes the session's own `todos()`.
 */
import type { SessionEvent, TodoItem } from "@nathapp/nax-agent";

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
