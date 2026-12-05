/**
 * A Bash card's command, for the one-line argument and for an expanded card's rows.
 *
 * An agent prefixes nearly every shell call with `cd <repo> && `, which filled the card's
 * 60-character argument on its own, so the command a reader wants was never visible. This is a
 * leaf module: its only import is `card-text.ts`, never `tool-card.ts`, so it cannot join a
 * cycle with the card model that dispatches to it.
 */
import { firstLine, splitLines } from "./card-text";

/** What opens the first row of an expanded command, and what indents every later one. */
const FIRST_ROW_PREFIX = "$ ";
const LATER_ROW_INDENT = "  ";

/**
 * One `cd <target>` segment and the `&&` or `;` that ends it, at the very start of the line:
 * the target is a double-quoted or a single-quoted string, or one run of characters that are
 * neither whitespace nor a separator. Whitespace may or may not surround the separator.
 */
const LEADING_CD_SEGMENT = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/;

/**
 * Drop the leading `cd` segments one at a time. A command that is nothing but a `cd` keeps it
 * — shell `cd /a` runs a directory change and reports whatever that failed at, and a reader
 * seeing an empty argument would learn nothing. Stopping before a removal that would leave
 * only whitespace is what keeps `cd /a &&` readable too.
 */
function stripLeadingCdSegments(line: string): string {
  let rest = line;
  for (;;) {
    const segment = LEADING_CD_SEGMENT.exec(rest);
    if (segment === null) return rest;
    const next = rest.slice(segment[0].length);
    if (next.trim() === "") return rest;
    rest = next;
  }
}

/**
 * The card's one-line argument for a Bash command: its first line with the agent's leading
 * `cd <target> && `/`cd <target>;` segments taken off, so `cd /a && nax spec lint -f x` reads
 * `nax spec lint -f x`. Only segments at the very start count — `ls && cd /a` is unchanged.
 * The card elides the result at its argument limit, as it does for every other tool.
 */
export function bashCommandArg(command: string): string {
  return stripLeadingCdSegments(firstLine(command) ?? "");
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
