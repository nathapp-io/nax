/**
 * The text helpers a tool card shares: a text's lines, its first line, and its first line with
 * content in it.
 *
 * This is a leaf module — it imports nothing at all, and in particular nothing from
 * `tool-card.ts` — so a card's own modules (`tool-card-diff.ts`, `bash-command.ts`) can use
 * these helpers without joining a cycle.
 */

/**
 * A text's lines: one trailing newline is taken off (a file's final line break does
 * not open an empty last line), and an empty text has none.
 */
export function splitLines(text: string): readonly string[] {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body === "" ? [] : body.split("\n");
}

/** The first of a value's lines, or the value itself when it has one; undefined for no value. */
export function firstLine(value: string | undefined): string | undefined {
  return value?.split(/\r\n|[\r\n]/)[0];
}

/** The first line with content in it; undefined when the text is empty or blank. */
export function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  for (const line of text.split(/\r\n|[\r\n]/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}
