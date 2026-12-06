/**
 * Display columns — how many terminal cells a text occupies, and how to pad a text to a
 * column count.
 *
 * A listing aligns its columns in the cells a terminal draws, not in UTF-16 code units: `日本`
 * is two characters but four cells, so `padEnd` on its length would shift every column after
 * it. This is the non-TUI home of that measurement — a CLI or resource listing can pad
 * without importing the chat's rendering primitive — and `displayWidth` in
 * `src/tui/chat/styled-line.tsx` measures through it, so there is one `Bun.stringWidth` call
 * in `src/`.
 *
 * A leaf module: it imports nothing.
 */

/** The terminal cells `text` occupies: a CJK character or an emoji counts two. */
export function columnWidth(text: string): number {
  return Bun.stringWidth(text);
}

/** `text` followed by the blank cells that bring it to `columns` display columns, or as-is. */
export function padToColumns(text: string, columns: number): string {
  return text + " ".repeat(Math.max(0, columns - columnWidth(text)));
}

/** The display width of the widest of `texts`; 0 for none. */
export function widestColumns(texts: readonly string[]): number {
  return texts.reduce((widest, text) => Math.max(widest, columnWidth(text)), 0);
}
