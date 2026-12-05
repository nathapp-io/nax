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
