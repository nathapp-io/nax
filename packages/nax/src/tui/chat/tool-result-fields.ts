/**
 * Result fields — a tool result's own text as `key: value` lines, so a provider tool's JSON
 * result reads as fields instead of `{` alone or one minified line that wraps mid-token.
 *
 * The text is a tool's own result, not an LLM response, so it is parsed with a plain
 * `JSON.parse` rather than `parseLLMJson`: there is no fence or preamble to hunt for.
 *
 * Pure and layout-free: the card model (`tool-card.ts`, US-003) owns the line caps, the tones
 * and the collapse count. Everything here is the shape of the text itself. The one thing the
 * card does tell it is whether the card is expanded: a field whose value is an array of
 * scalars reads `key: [a, b, c]` while collapsed and one `- item` row per item when expanded.
 */

/** A line break inside a value: `\r\n` counts as one, so it never leaves a blank line behind. */
const LINE_BREAK = /\r\n|\r|\n/;
/** Every line break in a string, for flattening a scalar-array item onto one line. */
const ALL_LINE_BREAKS = /\r\n|\r|\n/g;
/** One nesting level. */
const INDENT = "  ";
/** How a value that is present but empty reads: it is data, not an absent field. */
const EMPTY_STRING = '""';
const EMPTY_OBJECT = "{}";
const EMPTY_ARRAY = "[]";
/** A block array's item starts after the bullet and pads its later lines to match. */
const ITEM_BULLET = "- ";
const ITEM_PAD = "  ";

/** A parsed text, or undefined when the text is not JSON at all (`null` is a JSON value). */
interface Parsed {
  readonly value: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** An object or an array: the only values a card can lay out as fields. */
function isContainer(value: unknown): boolean {
  return isObject(value) || isArray(value);
}

/** The value a text parses to; the wrapper tells "not JSON" apart from the JSON value `null`. */
function parseJsonValue(text: string): Parsed | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    // Not JSON: the card falls back to the result's own lines.
    return undefined;
  }
}

/** The text with one trailing line break taken off, so it opens no empty last line. */
function withoutTrailingBreak(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\r") || text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

/** A string's lines, its one trailing line break dropped first. */
function stringLines(text: string): readonly string[] {
  return withoutTrailingBreak(text).split(LINE_BREAK);
}

/** Whether a string has a line break left once its trailing one is dropped. */
function isMultiLine(text: string): boolean {
  return LINE_BREAK.test(withoutTrailingBreak(text));
}

/**
 * A scalar's text: a string unquoted and flattened onto one line (an empty one keeps its
 * quotes, so a field that is empty is not mistaken for one that is absent), and a number, a
 * boolean or `null` as its JSON text.
 */
function scalarText(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value);
  const flat = withoutTrailingBreak(value).replace(ALL_LINE_BREAKS, " ");
  return flat === "" ? EMPTY_STRING : flat;
}

/** An array holding no object and no array, so it fits on its field's own line. */
function isScalarArray(items: readonly unknown[]): boolean {
  return items.every((item) => !isContainer(item));
}

/** An all-scalar array inline: `[a, b, c]`, its items joined by `, `. */
function inlineArray(items: readonly unknown[]): string {
  return `[${items.map((item) => scalarText(item)).join(", ")}]`;
}

/**
 * A value that reads on its field's own line — a scalar, an empty container, an all-scalar
 * array — or undefined for one that reads as a block below it. An all-scalar array reads
 * inline here whatever the card's expansion: `entryLines` claims it first when the card is
 * expanded, and an array that is itself an item of an array stays inline even then.
 */
function inlineValue(value: unknown): string | undefined {
  if (isArray(value)) {
    if (value.length === 0) return EMPTY_ARRAY;
    return isScalarArray(value) ? inlineArray(value) : undefined;
  }
  if (isObject(value)) return Object.keys(value).length === 0 ? EMPTY_OBJECT : undefined;
  if (typeof value === "string" && isMultiLine(value)) return undefined;
  return scalarText(value);
}

/** Lines laid out one level deeper; an empty line stays empty, so no line ends in spaces. */
function nestedLines(lines: readonly string[], depth: number): readonly string[] {
  const prefix = INDENT.repeat(depth);
  return lines.map((line) => (line === "" ? "" : `${prefix}${line}`));
}

/** An object's fields in their JSON order, each on its own line at `depth`. */
function fieldLines(value: Record<string, unknown>, depth: number, expanded: boolean): readonly string[] {
  return Object.entries(value).flatMap(([key, item]) => entryLines(key, item, depth, expanded));
}

/**
 * Whether a field's all-scalar array reads as a block of its own rows — one `- item` per item,
 * one level deeper than the field — which only the expanded view asks for. A collapsed card
 * keeps every array on its field's own line, and an empty one reads `[]` either way.
 */
function readsAsBlock(items: readonly unknown[], expanded: boolean): boolean {
  return expanded && items.length > 0 && isScalarArray(items);
}

/**
 * One field: `key: value` when the value reads inline, otherwise `key:` above the value's
 * lines — and, expanded, a `key:` above one row per item of an all-scalar array.
 */
function entryLines(key: string, value: unknown, depth: number, expanded: boolean): readonly string[] {
  const head = `${INDENT.repeat(depth)}${key}:`;
  if (isArray(value) && readsAsBlock(value, expanded)) {
    return [head, ...nestedLines(blockLines(value, 0, expanded), depth + 1)];
  }
  const inline = inlineValue(value);
  if (inline !== undefined) return [`${head} ${inline}`];
  return [head, ...nestedLines(blockValueLines(value, expanded), depth + 1)];
}

/**
 * A value that reads as a block below its field: a multi-line string's lines, a block array's
 * items, or a non-empty object's fields. A scalar and an empty container read inline instead,
 * so `inlineValue` claims them before this runs.
 */
function blockValueLines(value: unknown, expanded: boolean): readonly string[] {
  if (typeof value === "string") return stringLines(value);
  if (isArray(value)) return blockLines(value, 0, expanded);
  if (isObject(value)) return fieldLines(value, 0, expanded);
  return [];
}

/** An array as a block: each item's own lines after the bullet, at `depth`. */
function blockLines(items: readonly unknown[], depth: number, expanded: boolean): readonly string[] {
  return items.flatMap((item) => nestedLines(markedItem(itemLines(item, expanded)), depth));
}

/** An item's own lines with the bullet on the first and the pad on the rest; an empty line stays empty. */
function markedItem(lines: readonly string[]): readonly string[] {
  return lines.map((line, index) => {
    if (line === "") return "";
    return `${index === 0 ? ITEM_BULLET : ITEM_PAD}${line}`;
  });
}

/**
 * An array item's own lines, unindented: a scalar's text, a multi-line string's lines, an
 * all-scalar array inline, `{}` or `[]` when empty, and otherwise the item rendered by these
 * same rules. Only a field's value becomes a block of `- ` rows, so an array that is itself
 * an item stays inline even in the expanded view.
 */
function itemLines(item: unknown, expanded: boolean): readonly string[] {
  const inline = inlineValue(item);
  if (inline !== undefined) return [inline];
  return blockValueLines(item, expanded);
}

/**
 * The lines a parsed top-level value renders as, or undefined when it is not an object or an
 * array. A top-level array is always a block, even one holding only scalars; a field's
 * all-scalar array is the inline one, unless the card is expanded.
 */
function renderRoot(value: unknown, expanded: boolean): readonly string[] | undefined {
  if (isArray(value)) return value.length === 0 ? [EMPTY_ARRAY] : blockLines(value, 0, expanded);
  if (!isObject(value)) return undefined;
  return Object.keys(value).length === 0 ? [EMPTY_OBJECT] : fieldLines(value, 0, expanded);
}

/**
 * A tool result's text as `key: value` lines, or undefined when the text is not JSON
 * the card can lay out this way.
 *
 * The whole trimmed text is tried first. Failing that, its first line is tried and the rest
 * of the lines follow it verbatim — a nax provider often appends an instruction after its
 * JSON (`{"chain":"c1",…}` then `Call step 1 now.`). The suffix is taken from the original
 * text, not the trimmed one, so only its own last line break goes and any blank line above
 * that break survives. Anything else has no fields to show: prose, a JSON scalar, and JSON
 * the 4096-byte preview cap cut short.
 *
 * `options.expanded` lays a field's all-scalar array out one item per row (`key:`, then
 * `- item` lines one level deeper) instead of the inline `key: [a, b, c]`. Every other line
 * is the same either way, and an empty array still reads `[]`.
 */
export function resultFieldLines(
  text: string,
  options?: { readonly expanded?: boolean },
): readonly string[] | undefined {
  const expanded = options?.expanded === true;
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const whole = parseJsonValue(trimmed);
  const rendered = whole === undefined ? undefined : renderRoot(whole.value, expanded);
  if (rendered !== undefined) return rendered;
  const lines = withoutTrailingBreak(text.trimStart()).split(LINE_BREAK);
  if (lines.length < 2) return undefined;
  const first = parseJsonValue(lines[0] ?? "");
  const head = first === undefined ? undefined : renderRoot(first.value, expanded);
  if (head === undefined) return undefined;
  return [...head, ...lines.slice(1)];
}
