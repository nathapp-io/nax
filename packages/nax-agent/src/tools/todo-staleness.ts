/**
 * The stale-list notice: a session-scoped tracker that counts tool calls since
 * the native todo list last changed and, every TODO_STALE_CALLS calls while an
 * item is still open, nudges the model to update it. Type-only imports from
 * native/ keep this module free of a runtime edge into it.
 */
import type { LoopHandlerEntry } from "#src/native/session/loop-events/types";
import type { SessionEventBody } from "#src/session/agent-session-types";
import { type TodoItem, todoProgressText } from "#src/session/todo-list";

export const TODO_STALE_CALLS = 10;

const TODO_TOOL = "nax-todo__todo";

export interface TodoStalenessTracker {
  /** Observe a session event body; a `todo_list` body replaces the list and resets the count. */
  observe(body: SessionEventBody): void;
  /** The `before_tool` loop-handler entry (plugin id `nax-todo`). */
  readonly entry: LoopHandlerEntry;
}

/** The notice text for a list that has not changed in `calls` tool calls. */
export function todoStaleNotice(items: readonly TodoItem[], calls: number): string {
  return `[todo] The todo list has not changed in the last ${calls} tool calls: ${todoProgressText(items)} If an item is done, update the list with the todo tool.`;
}

export function createTodoStalenessTracker(seed: readonly TodoItem[] | undefined): TodoStalenessTracker {
  let list: readonly TodoItem[] | undefined = seed;
  let callsSinceUpdate = 0;
  return {
    observe(body) {
      if (body.type !== "todo_list") return;
      list = body.items.length === 0 ? undefined : body.items;
      callsSinceUpdate = 0;
    },
    entry: {
      plugin: "nax-todo",
      event: "before_tool",
      handler: (payload) => {
        if (!("call" in payload) || payload.call.name === TODO_TOOL) return undefined;
        callsSinceUpdate++;
        if (list === undefined || !list.some((i) => i.status !== "completed")) return undefined;
        if (callsSinceUpdate < TODO_STALE_CALLS) return undefined;
        callsSinceUpdate = 0;
        return { kind: "nudge", text: todoStaleNotice(list, TODO_STALE_CALLS) };
      },
    },
  };
}
