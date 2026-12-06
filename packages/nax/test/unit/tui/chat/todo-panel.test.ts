import { describe, expect, test } from "bun:test";
import type { SessionEvent, TodoItem } from "@nathapp/nax-agent";
import { TODO_PANEL_MAX_ROWS } from "@/tui/chat/layout-todo";
import { resolveChatTheme } from "@/tui/chat/theme";
import { reduceTodoPanel, todoPanelRows } from "@/tui/chat/todo-panel";

const base = { sessionId: "s", turnId: "t", at: "now", metadata: {} };
const a: TodoItem = { text: "Read", status: "pending" };
const done: TodoItem = { text: "Read", status: "completed" };

function todoEvent(items: readonly TodoItem[]): SessionEvent {
  return { ...base, type: "todo_list", source: "tool", items };
}

describe("reduceTodoPanel", () => {
  test("AC-1 a todo_list event replaces the list", () => {
    expect(reduceTodoPanel(undefined, todoEvent([a]))).toEqual([a]);
  });

  test("AC-2 an empty todo_list clears the list", () => {
    expect(reduceTodoPanel([a], todoEvent([]))).toBeUndefined();
  });

  test("AC-3 turn_start clears an all-completed list", () => {
    expect(reduceTodoPanel([done, done], { ...base, type: "turn_start" })).toBeUndefined();
  });

  test("AC-4 turn_start keeps a list with a pending item", () => {
    const list = [done, a];
    expect(reduceTodoPanel(list, { ...base, type: "turn_start" })).toBe(list);
  });

  test("AC-5 text_delta leaves the list", () => {
    const list = [a];
    expect(reduceTodoPanel(list, { ...base, type: "text_delta", round: 0, text: "x" })).toBe(list);
  });

  test("AC-6 a cancelled turn_end leaves the list", () => {
    const list = [a];
    const end: SessionEvent = {
      ...base,
      type: "turn_end",
      status: "cancelled",
      output: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
    };
    expect(reduceTodoPanel(list, end)).toBe(list);
  });
});

describe("todoPanelRows", () => {
  test("US-003 AC-8 the header is one muted span and every item row carries no colour", () => {
    const theme = resolveChatTheme({ env: {}, colorLevel: 3 });
    const rows = todoPanelRows(
      [
        { text: "a", status: "completed" },
        { text: "b", status: "in_progress" },
        { text: "c", status: "pending" },
      ],
      TODO_PANEL_MAX_ROWS,
      20,
      theme,
    );
    expect(rows[0]).toEqual([{ text: "── Todo 1/3 ────────", color: "muted" }]);
    expect(rows.slice(1)).toEqual([[{ text: "  ✓ a" }], [{ text: "  ▸ b" }], [{ text: "  ○ c" }]]);
  });
});
