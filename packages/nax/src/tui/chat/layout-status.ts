/**
 * Status entries — the lines the transcript draws for the screen's own statements rather
 * than the model's words: the welcome banner at mount, a notice, a warning, an error, an
 * interruption, and the decode speed a finished turn measured (US-007).
 *
 * Each is a glyph and its text, coloured by what it says, and each is measured in the
 * layout's columns by the shared engine in `layout-lines.ts`: a long notice wraps at a word
 * boundary with blank columns as wide as its glyph on every continuation. A status entry is
 * one statement, so text the host supplies with a line break in it is flattened to one row
 * before it is wrapped — the break is data, not formatting. Every such string passes through
 * `sanitizeText` before it becomes span text.
 *
 * The banner's counts are the entry's own numbers (US-020 collects them from the host), so
 * this module never reads the host and a missing catalogue is simply the entry's zeros.
 */
import { type LayoutContext, oneLine, prefixedLine, resultPrefix, SPACE, styled } from "./layout-lines";
import { type StyledLine, sanitizeText } from "./styled-line";
import type { ChatColorToken, ChatGlyphs } from "./theme";
import type { TranscriptEntry } from "./transcript-model";

type WelcomeEntry = Extract<TranscriptEntry, { kind: "welcome" }>;
type StatusEntry = Extract<TranscriptEntry, { kind: "notice" | "warning" | "error" }>;
type TurnStatsEntry = Extract<TranscriptEntry, { kind: "turn-stats" }>;

/** The banner's closing line: where a new session goes first. */
const WELCOME_TIPS = "/feature <name> loads a spec · /resume picks a session · /help lists commands";
/** What separates one count from the next on the banner's summary line. */
const COUNT_SEPARATOR = " · ";
/** The row an interrupted turn leaves behind. */
const INTERRUPTED = "Interrupted by user";

/** The glyph and the colour each status entry draws with. */
const STATUS_STYLE = {
  notice: { glyph: "notice", color: "muted" },
  warning: { glyph: "warning", color: "warning" },
  error: { glyph: "error", color: "danger" },
} as const satisfies Record<StatusEntry["kind"], { readonly glyph: keyof ChatGlyphs; readonly color: ChatColorToken }>;

/** The MCP count's parenthetical: how many are connected, and what the lock is holding back. */
function mcpDetail(entry: WelcomeEntry): string {
  const problems = [
    ...(entry.mcpNotLocked > 0 ? [`${entry.mcpNotLocked} not locked`] : []),
    ...(entry.mcpWithheld > 0 ? [`${entry.mcpWithheld} ${entry.mcpWithheld === 1 ? "tool" : "tools"} withheld`] : []),
  ];
  const connected = `${entry.mcpConnected} connected`;
  return problems.length === 0 ? connected : `${[connected, ...problems].join(", ")}${COUNT_SEPARATOR}run nax mcp lock`;
}

/** The banner's summary line: what the session has to work with, and how much is live. */
function countParts(entry: WelcomeEntry): readonly string[] {
  return [
    `skills ${entry.skills}`,
    `commands ${entry.commands}`,
    `mcp ${entry.mcpServers} (${mcpDetail(entry)})`,
    `agents ${entry.agents}`,
  ];
}

/** One line of text at the layout's width, wrapped with no indent of its own. */
function rowsOf(text: string, color: ChatColorToken, context: LayoutContext): readonly StyledLine[] {
  return prefixedLine([styled(text, { color })], [], context);
}

/**
 * The welcome banner: counts then tips, both muted and wrapped like any other line so a
 * narrow terminal keeps every one of them. The product title belongs to the header.
 */
export function welcomeLines(entry: WelcomeEntry, context: LayoutContext): readonly StyledLine[] {
  return [
    ...rowsOf(countParts(entry).join(COUNT_SEPARATOR), "muted", context),
    ...rowsOf(WELCOME_TIPS, "muted", context),
  ];
}

/**
 * A notice, a warning or an error: its glyph and a space, then the text in the colour that
 * carries the severity. The glyph and the text share the colour — the line is one statement
 * — and a wrapped continuation starts under the text, clear of the glyph.
 */
export function statusLines(entry: StatusEntry, context: LayoutContext): readonly StyledLine[] {
  const { glyph, color } = STATUS_STYLE[entry.kind];
  const prefix = styled(`${context.theme.glyphs[glyph]}${SPACE}`, { color });
  return prefixedLine([styled(oneLine(sanitizeText(entry.text)), { color })], [prefix], context);
}

/**
 * An interruption: the result glyph behind the reply gutter and the reason, muted. It is
 * drawn where a card's result summary starts, because it is what the host said about the
 * turn rather than anything the model wrote.
 */
export function interruptedLines(context: LayoutContext): readonly StyledLine[] {
  const prefix = styled(resultPrefix(context.theme), { color: "muted" });
  return prefixedLine([styled(INTERRUPTED, { color: "muted" })], [prefix], context);
}

/**
 * A finished turn's measurement (US-007): the one muted row under the reply it measured. It
 * carries no glyph — it is a footnote to the reply, not a statement about the screen — and
 * its text is one row, so a narrow terminal wraps it rather than losing any of it.
 */
export function turnStatsLines(entry: TurnStatsEntry, context: LayoutContext): readonly StyledLine[] {
  return rowsOf(oneLine(sanitizeText(entry.text)), "muted", context);
}
