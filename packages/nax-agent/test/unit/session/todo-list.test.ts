import { describe, expect, test } from "bun:test";
import { normalizeTodoList, TODO_MAX_ITEMS, TODO_MAX_TEXT, type TodoStatus } from "@nathapp/nax-agent";
import { todoProgressText } from "#src/session/todo-list";

const item = (text: string, status: TodoStatus = "pending") => ({ text, status });
const many = (n: number) => Array.from({ length: n }, (_, i) => item(`t${i}`));

describe("normalizeTodoList strict", () => {
  test("AC-1 keeps valid items in order", () => {
    const input = [item("Read", "completed"), item("Fix", "in_progress"), item("Test", "pending")];
    expect(normalizeTodoList(input, "strict")).toEqual({ ok: true, items: input });
  });
  test("AC-2 collapses newlines and trims", () => {
    const r = normalizeTodoList([item("  Fix\r\nparser  ")], "strict");
    expect(r).toEqual({ ok: true, items: [{ text: "Fix parser", status: "pending" }] });
  });
  test("AC-3 31 items refused naming 30", () => {
    const r = normalizeTodoList(many(31), "strict");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("30");
  });
  test("AC-4 blank text refused", () => {
    expect(normalizeTodoList([item("   ")], "strict").ok).toBe(false);
  });
  test("AC-5 201-char text refused", () => {
    expect(normalizeTodoList([item("a".repeat(201))], "strict").ok).toBe(false);
  });
  test("AC-6 bad status refused", () => {
    expect(normalizeTodoList([{ text: "x", status: "done" }], "strict").ok).toBe(false);
  });
  test("AC-7 two in_progress refused", () => {
    const r = normalizeTodoList([item("a", "in_progress"), item("b", "in_progress")], "strict");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("in_progress");
  });
  test("AC-8 empty array valid", () => {
    expect(normalizeTodoList([], "strict")).toEqual({ ok: true, items: [] });
  });
  test("AC-9 non-array refused", () => {
    expect(normalizeTodoList("x", "strict").ok).toBe(false);
  });
  test("AC-10 non-string text refused", () => {
    expect(normalizeTodoList([{ text: 5, status: "pending" }], "strict").ok).toBe(false);
  });
});

describe("normalizeTodoList lenient", () => {
  test("AC-11 drops non-objects and non-string text", () => {
    const r = normalizeTodoList([null, { text: 5, status: "pending" }, item("Keep")], "lenient");
    expect(r).toEqual({ ok: true, items: [item("Keep")] });
  });
  test("AC-12 keeps first 30", () => {
    const r = normalizeTodoList(many(35), "lenient");
    expect(r.items).toEqual(many(30));
  });
  test("AC-13 truncates text to 200", () => {
    const r = normalizeTodoList([item("b".repeat(250))], "lenient");
    expect(r.items[0]?.text).toBe("b".repeat(200));
  });
  test("AC-14 drops empty text and bad status", () => {
    const r = normalizeTodoList([item(""), item("Keep"), { text: "Bad", status: "done" }], "lenient");
    expect(r).toEqual({ ok: true, items: [item("Keep")] });
  });
  test("AC-15 passes several in_progress", () => {
    const r = normalizeTodoList([item("a", "in_progress"), item("b", "in_progress")], "lenient");
    expect(r.items.map((i) => i.status)).toEqual(["in_progress", "in_progress"]);
  });
  test("non-array yields empty", () => {
    expect(normalizeTodoList(7, "lenient")).toEqual({ ok: true, items: [] });
  });
});

describe("todoProgressText", () => {
  test("AC-1 completed, in progress and next", () => {
    expect(todoProgressText([item("a", "completed"), item("b", "in_progress"), item("c")])).toBe(
      '1/3 completed. In progress: "b". Next: "c".',
    );
  });
  test("AC-2 only pending names next", () => {
    expect(todoProgressText([item("a"), item("b")])).toBe('0/2 completed. Next: "a".');
  });
  test("AC-3 all completed", () => {
    expect(todoProgressText([item("a", "completed"), item("b", "completed")])).toBe("2/2 completed.");
  });
  test("AC-4 next is first pending in list order", () => {
    expect(todoProgressText([item("a"), item("b", "in_progress")])).toBe('0/2 completed. In progress: "b". Next: "a".');
  });
});

test("AC-16 constants exported from public entry", () => {
  expect(TODO_MAX_ITEMS).toBe(30);
  expect(TODO_MAX_TEXT).toBe(200);
});
