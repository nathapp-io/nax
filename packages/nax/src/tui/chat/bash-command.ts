/**
 * A Bash card's command, for the one-line argument and for an expanded card's rows.
 *
 * An agent prefixes nearly every shell call with `cd <repo> && ` and often with a leading
 * `export NAME=value;` as well, which together filled the card's 60-character argument on its
 * own, so the command a reader wants was never visible. This is a leaf module: its only import
 * is `card-text.ts`, never `tool-card.ts`, so it cannot join a cycle with the card model that
 * dispatches to it.
 */
import { firstLine, splitLines } from "./card-text";

/** What opens the first row of an expanded command, and what indents every later one. */
const FIRST_ROW_PREFIX = "$ ";
const LATER_ROW_INDENT = "  ";

/** A shell variable name: a letter or `_`, then letters, digits and `_`. */
const NAME_PATTERN = "[A-Za-z_][A-Za-z0-9_]*";

/**
 * One `NAME=value` assignment: a double-quoted string, a single-quoted string, or one run of
 * characters that are neither whitespace nor a separator.
 */
const ASSIGNMENT_PATTERN = `${NAME_PATTERN}=(?:"[^"]*"|'[^']*'|[^\\s;&]+)`;

/**
 * One leading setup segment and the `&&` or `;` that ends it, at the very start of the line:
 *
 *   - `cd <target>` — a quoted string, or one run of characters that are neither whitespace
 *     nor a separator;
 *   - `export NAME=value [NAME=value …]` — the only segment that takes more than one;
 *   - a bare `NAME=value`, exactly one.
 *
 * A segment with no separator after it (`FOO=1 bun test`) is part of the command, not a setup
 * segment, and `export NAME` with no value is not an assignment at all: neither matches.
 * Whitespace may or may not surround the separator.
 */
const LEADING_SEGMENT = new RegExp(
  `^(?:cd\\s+(?:"[^"]*"|'[^']*'|[^\\s;&]+)|export\\s+${ASSIGNMENT_PATTERN}(?:\\s+${ASSIGNMENT_PATTERN})*|${ASSIGNMENT_PATTERN})\\s*(?:&&|;)\\s*`,
);

/**
 * Drop the leading setup segments — `cd <target>`, `export NAME=value …` and a bare
 * `NAME=value` — one at a time, in any order. A command that is nothing but such segments
 * keeps the last one: shell `cd /a` runs a directory change and reports whatever that failed
 * at, and a reader seeing an empty argument would learn nothing. Stopping before a removal
 * that would leave only whitespace is what keeps `cd /a &&` readable too.
 */
function stripLeadingSegments(line: string): string {
  let rest = line;
  for (;;) {
    const segment = LEADING_SEGMENT.exec(rest);
    if (segment === null) return rest;
    const next = rest.slice(segment[0].length);
    if (next.trim() === "") return rest;
    rest = next;
  }
}

/**
 * The card's one-line argument for a Bash command: its first line with the leading setup
 * segments (`cd <target>`, `export NAME=value …`, `NAME=value`) taken off, so
 * `cd /a && export B=1; nax spec lint -f x` reads `nax spec lint -f x`. Only segments at the
 * very start count — `ls && cd /a` is unchanged. The card elides the result at its argument
 * limit, as it does for every other tool.
 */
export function bashCommandArg(command: string): string {
  return stripLeadingSegments(firstLine(command) ?? "");
}

/**
 * The whole command for an expanded card: unstripped and unelided, one row per line, the first
 * prefixed `$ ` and every later line indented two columns.
 */
export function bashCommandRows(command: string): readonly string[] {
  return splitLines(command).map((line, index) =>
    index === 0 ? `${FIRST_ROW_PREFIX}${line}` : `${LATER_ROW_INDENT}${line}`,
  );
}
