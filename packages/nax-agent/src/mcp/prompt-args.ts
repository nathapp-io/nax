/**
 * The positional arguments of `/server:prompt`, and the usage line shown when one is missing.
 * Tokens are split on space, tab and newline; a `"` opens a quoted token only at the start of a
 * token, so a quote inside an unquoted one stays literal. The last declared argument takes the
 * rest of the line exactly as typed, quotes included, which is why every token keeps the offset
 * it started at: the normal tokens drop their quotes, the overflowing one is a slice of the
 * original line.
 *
 * A host typing a prompt's arguments needs the same grammar, limits and refusal wording as the
 * caller that renders it, so both live here rather than in each front end.
 */
import type { McpPromptArgument } from "#src/mcp/types";

/** A token's value — its quote marks removed when it was quoted — and where it started. */
interface Token {
  readonly value: string;
  /** Offset of the token in the line: the opening quote's when it was quoted. */
  readonly start: number;
}

export type ParsedPromptArgs = { readonly ok: true; readonly args: Record<string, string> } | { readonly ok: false };

const SPACE = " ";
const TAB = "\t";
const NEWLINE = "\n";
const QUOTE = '"';

function isSpace(char: string): boolean {
  return char === SPACE || char === TAB || char === NEWLINE;
}

/**
 * One token starting at `index` and the index the next one starts at. An unclosed quote runs to
 * the end of the line; text right after a closing quote starts the next token, which is why a
 * quoted token does not consume the rest of its run.
 */
function tokenAt(rest: string, index: number): { readonly token: Token; readonly next: number } {
  if (rest[index] !== QUOTE) {
    let end = index;
    while (end < rest.length && !isSpace(rest[end])) end += 1;
    return { token: { value: rest.slice(index, end), start: index }, next: end };
  }
  const close = rest.indexOf(QUOTE, index + 1);
  if (close < 0) return { token: { value: rest.slice(index + 1), start: index }, next: rest.length };
  return { token: { value: rest.slice(index + 1, close), start: index }, next: close + 1 };
}

/** The line's tokens in order, each with the offset it started at. */
function tokenize(rest: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < rest.length) {
    if (isSpace(rest[index])) {
      index += 1;
      continue;
    }
    const { token, next } = tokenAt(rest, index);
    tokens.push(token);
    index = next;
  }
  return tokens;
}

/**
 * The declared arguments the tokens fill, in declaration order. The last declared argument takes
 * the line from its token's start to the end, trimmed and as typed (quotes included), whenever
 * there are more tokens than arguments — "a.ts be very strict" gives focus "be very strict"
 * rather than "be". An argument with no token is left out entirely.
 *
 * The record is built with `Object.fromEntries`, which defines an own property per entry: a
 * server may declare an argument named `__proto__`, and assigning that name on a plain object
 * would run Object.prototype's setter instead of adding the key, leaving a supplied argument
 * reading as missing.
 */
function fillArgs(
  rest: string,
  tokens: readonly Token[],
  declared: readonly McpPromptArgument[],
): Record<string, string> {
  const filled: [string, string][] = [];
  const last = declared.length - 1;
  for (let index = 0; index < declared.length && index < tokens.length; index += 1) {
    const token = tokens[index];
    const overflow = index === last && tokens.length > declared.length;
    filled.push([declared[index].name, overflow ? rest.slice(token.start).trim() : token.value]);
  }
  return Object.fromEntries(filled);
}

/**
 * Whether two declared arguments share a name. The wire record has one key per name, so a
 * declaration that repeats one cannot carry both values: the line would silently overwrite the
 * earlier token with the later one, and the server would see a different request than the typed one.
 */
function repeatsAName(declared: readonly McpPromptArgument[]): boolean {
  return new Set(declared.map((argument) => argument.name)).size !== declared.length;
}

/**
 * The declared arguments filled from the typed line.
 *
 * `ok: false` when a required argument got no token, and when the line says something a prompt
 * declaring no argument cannot take: either way the caller shows the usage line and sends nothing.
 * A quoted empty token is a given value (`""`), while no token leaves the argument out — the two
 * are different, so a token's presence is what fills an argument. Requiredness is a position, not a
 * name: token i fills argument i, so the check is whether the line reached that argument at all.
 */
export function parsePromptArgs(rest: string, declared: readonly McpPromptArgument[]): ParsedPromptArgs {
  const tokens = tokenize(rest);
  if (declared.length === 0) return rest.trim() === "" ? { ok: true, args: {} } : { ok: false };
  if (repeatsAName(declared)) return { ok: false };
  const missing = declared.some((argument, index) => argument.required && index >= tokens.length);
  return missing ? { ok: false } : { ok: true, args: fillArgs(rest, tokens, declared) };
}

/**
 * How to type the command: its server and prompt, then each declared argument — required in
 * angle brackets, optional in square ones, in the server's own order.
 */
export function promptUsage(serverId: string, prompt: string, declared: readonly McpPromptArgument[]): string {
  const args = declared.map((argument) => (argument.required ? ` <${argument.name}>` : ` [${argument.name}]`));
  return `usage: /${serverId}:${prompt}${args.join("")}`;
}
