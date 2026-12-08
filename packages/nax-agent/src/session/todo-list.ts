import type { TranscriptDoc } from "#src/native/session/transcript-types";
import type { SessionEventBody } from "./agent-session-types.ts";

/**
 * Todo list vocabulary and normalisation. The list is always sent and stored
 * whole; every consumer replaces, never merges. `strict` backs the native tool
 * (refuses bad input with a message); `lenient` backs ACP plans (never refuses).
 */

export type TodoStatus = "pending" | "in_progress" | "completed";

export type TodoItem = { readonly text: string; readonly status: TodoStatus };

export const TODO_MAX_ITEMS = 30;
export const TODO_MAX_TEXT = 200;

type StrictResult =
  | { readonly ok: true; readonly items: readonly TodoItem[] }
  | { readonly ok: false; readonly error: string };
type LenientResult = { readonly ok: true; readonly items: readonly TodoItem[] };

const STATUSES: readonly string[] = ["pending", "in_progress", "completed"];

function cleanText(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

function isStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && STATUSES.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strict(entries: unknown): StrictResult {
  if (!Array.isArray(entries)) return { ok: false, error: "todos must be an array" };
  if (entries.length > TODO_MAX_ITEMS) {
    return { ok: false, error: `at most ${TODO_MAX_ITEMS} todo items are allowed, got ${entries.length}` };
  }
  const items: TodoItem[] = [];
  let inProgress = 0;
  for (const [i, entry] of entries.entries()) {
    if (!isRecord(entry)) return { ok: false, error: `todo item ${i} must be an object` };
    if (typeof entry.text !== "string") return { ok: false, error: `todo item ${i} text must be a string` };
    const text = cleanText(entry.text);
    if (text.length === 0) return { ok: false, error: `todo item ${i} text must not be empty` };
    if (text.length > TODO_MAX_TEXT) {
      return { ok: false, error: `todo item ${i} text must be at most ${TODO_MAX_TEXT} characters` };
    }
    if (!isStatus(entry.status)) {
      return { ok: false, error: `todo item ${i} status must be pending, in_progress or completed` };
    }
    if (entry.status === "in_progress") inProgress++;
    items.push({ text, status: entry.status });
  }
  if (inProgress > 1) return { ok: false, error: "at most one todo item may be in_progress" };
  return { ok: true, items };
}

function lenient(entries: unknown): LenientResult {
  if (!Array.isArray(entries)) return { ok: true, items: [] };
  const items: TodoItem[] = [];
  for (const entry of entries.slice(0, TODO_MAX_ITEMS)) {
    if (!isRecord(entry) || typeof entry.text !== "string" || !isStatus(entry.status)) continue;
    const text = cleanText(entry.text).slice(0, TODO_MAX_TEXT);
    if (text.length === 0) continue;
    items.push({ text, status: entry.status });
  }
  return { ok: true, items };
}

export function normalizeTodoList(entries: unknown, mode: "strict"): StrictResult;
export function normalizeTodoList(entries: unknown, mode: "lenient"): LenientResult;
export function normalizeTodoList(entries: unknown, mode: "strict" | "lenient"): StrictResult | LenientResult;
export function normalizeTodoList(entries: unknown, mode: "strict" | "lenient"): StrictResult | LenientResult {
  return mode === "strict" ? strict(entries) : lenient(entries);
}

/** The replace-or-clear rule: a todo_list event replaces the list, an empty one clears it. */
export function applyTodoEvent(
  current: readonly TodoItem[] | undefined,
  body: SessionEventBody,
): readonly TodoItem[] | undefined {
  if (body.type !== "todo_list") return current;
  return body.items.length === 0 ? undefined : body.items;
}

/** `<done>/<total> completed.` plus the in-progress and next-pending items when present. */
export function todoProgressText(items: readonly TodoItem[]): string {
  const done = items.filter((i) => i.status === "completed").length;
  let text = `${done}/${items.length} completed.`;
  const current = items.find((i) => i.status === "in_progress");
  if (current) text += ` In progress: "${current.text}".`;
  const next = items.find((i) => i.status === "pending");
  if (next) text += ` Next: "${next.text}".`;
  return text;
}

const TODO_TOOL = "nax-todo__todo";

function isSuccessResult(message: Extract<TranscriptDoc["messages"][number], { role: "tool-result" }>): boolean {
  let content = message.content;
  // Only the result builder can establish a nudge boundary. A separator in
  // arbitrary tool output is not evidence of a nudge (including old history).
  if ("nudgePrefixLength" in message) {
    const length = message.nudgePrefixLength;
    if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > content.length) return false;
    content = content.slice(length);
  }
  return content.startsWith("Todo updated:") || content === "Todo cleared.";
}

/**
 * Seeds a resumed session's list: the newest todo call whose stored result is a
 * success of the tool itself is selected (no fallback to older calls after
 * that); its input items must pass strict normalisation and be nonempty.
 */
function successfulTodoCalls(messages: TranscriptDoc["messages"]): readonly { readonly input: unknown }[] {
  const calls: { readonly input: unknown }[] = [];
  // Results belong to the round of the assistant message that precedes them.
  let round = new Map<string, unknown>();
  let ok = new Set<string>();
  // Flush in the assistant's toolCalls order (Map keeps insertion order).
  const flush = () => {
    for (const [id, input] of round) if (ok.has(id)) calls.push({ input });
  };
  for (const m of messages) {
    if (m.role === "assistant") {
      flush();
      round = new Map();
      ok = new Set();
      for (const c of m.toolCalls ?? []) if (c.name === TODO_TOOL) round.set(c.id, c.input);
    } else if (m.role === "tool-result" && m.isError !== true && isSuccessResult(m) && round.has(m.toolCallId)) {
      ok.add(m.toolCallId);
    }
  }
  flush();
  return calls;
}

export function todoListFromHistory(messages: TranscriptDoc["messages"]): readonly TodoItem[] | undefined {
  const newest = successfulTodoCalls(messages).at(-1);
  if (newest === undefined) return undefined;
  const entries = isRecord(newest.input) ? newest.input.items : undefined;
  const normalised = normalizeTodoList(entries, "strict");
  return normalised.ok && normalised.items.length > 0 ? normalised.items : undefined;
}
