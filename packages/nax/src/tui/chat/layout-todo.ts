/**
 * The todo panel's rows: a pure formatter from the session's checklist to the lines the
 * chat draws between the transcript and the status line. The caller allocates `maxRows`
 * (see `frame-layout.ts`) and passes the theme's glyphs.
 */
import type { TodoItem } from "@nathapp/nax-agent";
import { displayWidth, sanitizeText } from "./styled-line";

/** The most rows the panel ever draws, header included. */
export const TODO_PANEL_MAX_ROWS = 6;

/** The marks an item row and the overflow row use. */
export interface TodoGlyphs {
  readonly done: string;
  readonly active: string;
  readonly pending: string;
  readonly more: string;
}

export interface TodoPanelOptions {
  readonly maxRows: number;
  readonly width: number;
  readonly glyphs: TodoGlyphs;
}

/** Rows the header and the overflow row take away from the item window. */
const CHROME_ROWS = 2;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Clip to `width` display columns, never splitting a grapheme. */
function clip(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width));
  if (displayWidth(text) <= limit) return text;
  let out = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const w = displayWidth(segment);
    if (used + w > limit) break;
    out += segment;
    used += w;
  }
  return out;
}

function focusIndex(list: readonly TodoItem[]): number {
  const active = list.findIndex((item) => item.status === "in_progress");
  if (active !== -1) return active;
  return Math.max(
    0,
    list.findIndex((item) => item.status !== "completed"),
  );
}

function glyphFor(item: TodoItem, glyphs: TodoGlyphs): string {
  if (item.status === "completed") return glyphs.done;
  return item.status === "in_progress" ? glyphs.active : glyphs.pending;
}

/** The panel's rows, or none for no list or no room. */
export function todoPanelLines(list: readonly TodoItem[] | undefined, options: TodoPanelOptions): readonly string[] {
  if (list === undefined || list.length === 0) return [];
  const maxRows = Math.min(Math.floor(options.maxRows), TODO_PANEL_MAX_ROWS);
  if (maxRows < 1) return [];
  const total = list.length;
  const completed = list.filter((item) => item.status === "completed").length;
  if (completed === total) return [clip(`Todo ${total}/${total} done`, options.width)];
  const rows = [clip(`Todo ${completed}/${total}`, options.width)];
  if (maxRows === 1) return rows;
  const row = (item: TodoItem): string =>
    clip(` ${glyphFor(item, options.glyphs)} ${sanitizeText(item.text)}`, options.width);
  if (total <= maxRows - 1) return [...rows, ...list.map(row)];
  const slots = maxRows - CHROME_ROWS;
  const start = Math.min(Math.max(focusIndex(list) - Math.floor((slots - 1) / 2), 0), total - slots);
  const shown = list.slice(start, start + slots);
  return [...rows, ...shown.map(row), clip(`${options.glyphs.more} ${total - slots} more`, options.width)];
}
