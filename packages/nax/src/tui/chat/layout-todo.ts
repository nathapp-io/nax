/**
 * The todo panel's rows: a pure formatter from the session's checklist to the lines the
 * chat draws between the transcript and the status line. The caller allocates `maxRows`
 * (see `frame-layout.ts`) and passes the theme's glyphs.
 *
 * The panel reads as a panel rather than as transcript text: its header is flanked and
 * filled by the theme's rule glyph, and its item rows and overflow row sit behind two
 * spaces.
 */
import type { TodoItem } from "@nathapp/nax-agent";
import { displayWidth, sanitizeText } from "./styled-line";

/** The most rows the panel ever draws, header included. */
export const TODO_PANEL_MAX_ROWS = 6;

/** The marks an item row, the overflow row and the header's rules use. */
export interface TodoGlyphs {
  readonly done: string;
  readonly active: string;
  readonly pending: string;
  readonly more: string;
  readonly rule: string;
}

export interface TodoPanelOptions {
  readonly maxRows: number;
  readonly width: number;
  readonly glyphs: TodoGlyphs;
}

/** Rows the header and the overflow row take away from the item window. */
const CHROME_ROWS = 2;

/** The columns an item row and the overflow row sit behind. */
const ROW_INDENT = "  ";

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

/** The header from `── Todo 1/3 ` to `width`: a rule either side of the count, then the fill. */
function headerRow(count: string, options: TodoPanelOptions): string {
  const { rule } = options.glyphs;
  const limit = Math.max(0, Math.floor(options.width));
  const lead = clip(`${rule}${rule} Todo ${count} `, limit);
  const ruleWidth = displayWidth(rule);
  if (ruleWidth < 1) return lead;
  let fill = "";
  for (let used = displayWidth(lead); used + ruleWidth <= limit; used += ruleWidth) fill += rule;
  return lead + fill;
}

/** A panel row: an item's or the overflow row's text behind the panel's indent. */
function indentedRow(text: string, options: TodoPanelOptions): string {
  return clip(`${ROW_INDENT}${text}`, options.width);
}

/** The panel's rows, or none for no list or no room. */
export function todoPanelLines(list: readonly TodoItem[] | undefined, options: TodoPanelOptions): readonly string[] {
  if (list === undefined || list.length === 0) return [];
  const maxRows = Math.min(Math.floor(options.maxRows), TODO_PANEL_MAX_ROWS);
  if (maxRows < 1) return [];
  const total = list.length;
  const completed = list.filter((item) => item.status === "completed").length;
  if (completed === total) return [headerRow(`${total}/${total} done`, options)];
  const rows = [headerRow(`${completed}/${total}`, options)];
  if (maxRows === 1) return rows;
  const item = (entry: TodoItem): string =>
    indentedRow(`${glyphFor(entry, options.glyphs)} ${sanitizeText(entry.text)}`, options);
  if (total <= maxRows - 1) return [...rows, ...list.map(item)];
  const slots = maxRows - CHROME_ROWS;
  const start = Math.min(Math.max(focusIndex(list) - Math.floor((slots - 1) / 2), 0), total - slots);
  const shown = list.slice(start, start + slots);
  return [...rows, ...shown.map(item), indentedRow(`${options.glyphs.more} ${total - slots} more`, options)];
}
