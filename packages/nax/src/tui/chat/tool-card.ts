/**
 * Tool cards — the pure model behind one transcript tool row: its title, its
 * one-line argument, its tone, its summary lines and (for an Edit) its diff.
 *
 * The model carries no colour and no glyph: `CardLine.tone` names an intent and
 * the layout (`layout.ts`) maps it to a theme token, so the same card renders on
 * a light terminal, a 16-colour terminal or with colour off.
 */
import { GENERAL_AGENT_NAME } from "@/chat";
import { describeImageParts } from "@/chat/images";
import { SKILL_BASE_DIR_PREFIX } from "@/resources";
import { bashCommandArg, bashCommandRows } from "./bash-command";
import { contentLines, firstNonEmptyLine, splitLines } from "./card-text";
import { formatDuration } from "./duration";
import { providerArg } from "./provider-arg";
import { providerResultLines } from "./provider-result-lines";
import { filledPreviewCap, splitTruncationMarker, type TruncationMarker, truncationRow } from "./result-truncation";
import { agentAnswerRows } from "./tool-card-agent";
import { deletedSummaryText } from "./tool-card-delete";
import { type DiffLine, diffLines } from "./tool-card-diff";
import { errorRows } from "./tool-card-error";
import { isProviderTool, providerToolTitle } from "./tool-titles";
import type { ToolChild, TranscriptEntry } from "./transcript-model";

export { type DiffLine, diffLines } from "./tool-card-diff";

/** One tool call in the transcript; the only entry kind a card renders. */
type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

/** Milliseconds one second of a measured span stands for; `secondsBetween` yields seconds. */
const MILLIS_PER_SECOND = 1000;

/** One summary line, with the tone the layout paints it in. */
export interface CardLine {
  readonly text: string;
  readonly tone: "plain" | "muted" | "danger";
  /**
   * The line is one row whatever its length: the layout clips it at the row's width with a
   * trailing ellipsis instead of wrapping it. A running Bash call's live tail sets it, and so
   * does every line of a collapsed provider result, whose field preview shows one clipped row
   * per line until the card is expanded.
   */
  readonly clip?: boolean;
}

export interface ToolCardModel {
  readonly title: string;
  readonly arg?: string;
  readonly tone: "running" | "success" | "danger";
  /** Bash/Exec only: where the command ran, when the result said. The layout draws it as a muted marker. */
  readonly sandbox?: "sandboxed" | "unsandboxed";
  readonly summary: readonly CardLine[];
  readonly diff: readonly DiffLine[];
  /** Lines withheld while collapsed; 0 when expanded or nothing is withheld. */
  readonly hiddenLines: number;
  /**
   * The last summary line is the truncation row itself, which the layout folds into its
   * hidden-lines row. Set by `toolCardModel`; absent for every card that draws no such row.
   */
  readonly endsInTruncationRow?: true;
}

/** Longest argument shown beside a tool's title; the rest is elided. */
export const TOOL_ARG_LIMIT = 60;
/** A collapsed Bash result shows this many preview lines. */
export const BASH_PREVIEW_LINES = 3;
/** A collapsed ask_human result shows this many answer lines. */
export const ASK_PREVIEW_LINES = 4;
/** A collapsed provider tool result shows this many field (or raw result) lines. */
export const PROVIDER_PREVIEW_LINES = 3;
/** A collapsed Grep or Glob result shows this many preview lines. */
export const SEARCH_PREVIEW_LINES = 3;
/** A collapsed Edit diff shows this many lines. */
export const DIFF_PREVIEW_LINES = 12;
/** A running agent card previews this many of its nested tool calls. */
export const CHILD_PREVIEW_LINES = 3;
/** How many of a running Bash call's newest live-tail lines its card shows. */
export const CARD_TAIL_LINES = 5;
/** The most characters of one live-tail line the card model keeps; the layout clips the rest. */
export const CARD_TAIL_LINE_MAX_CHARS = 512;

/** The elision mark. Theme-independent on purpose: an argument is data, not decoration. */
const ELLIPSIS = "…";
/** The provider-qualified name of the `nax-agents` provider's `run` tool. */
const AGENT_RUN_TOOL = "nax-agents__run";
/** The provider-qualified name of the `nax-skills` provider's `load` tool. */
const SKILL_LOAD_TOOL = "nax-skills__load";
/** The provider-qualified name of the `nax-todo` provider's `todo` tool. */
const TODO_TOOL = "nax-todo__todo";
/** Tools whose argument is the file they touch. */
const PATH_TOOLS: ReadonlySet<string> = new Set(["Read", "Write", "Edit", "Delete"]);
/** The scratchpad tools, whose argument is the path inside the scratchpad. */
const SCRATCHPAD_TOOLS: ReadonlySet<string> = new Set(["ScratchpadRead", "ScratchpadWrite"]);
const TITLES: ReadonlyMap<string, string> = new Map([
  ["ask_human", "Asked"],
  [AGENT_RUN_TOOL, "Agent"],
  [SKILL_LOAD_TOOL, "Skill"],
  [TODO_TOOL, "Todo"],
]);
/** The only tools whose card says where the command ran: Bash and the Exec branch of RunCommand. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "RunCommand"]);
/** What an ok card says when its tool reported no text of its own. */
const DONE = "Done";

function stringField(source: unknown, field: string): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const value = Reflect.get(source, field);
  return typeof value === "string" ? value : undefined;
}

/** Line breaks carry no meaning in a one-line argument. */
function oneLine(value: string): string {
  return value.replace(/\r\n|[\r\n]/g, " ");
}

/** The number of lines in `text`, by the same rule as `splitLines`. */
function lineCount(text: string): number {
  return splitLines(text).length;
}

/**
 * The card's title: the tools with a plain name of their own keep it, a provider tool reads
 * as its provider and tool (`github__create_issue` -> `github · create issue`), and
 * everything else keeps the name the session reported. Both lookups are `Map`s so a tool
 * named after an `Object` member (`constructor`, `toString`, `__proto__`) comes back as
 * itself rather than as the inherited value.
 */
export function toolTitle(name: string): string {
  return TITLES.get(name) ?? providerToolTitle(name) ?? name;
}

/** A Bash call's argument: the command without the agent's `cd <repo> && ` prefix. */
function bashArg(input: unknown): string | undefined {
  const command = stringField(input, "command");
  return command === undefined ? undefined : bashCommandArg(command);
}

function grepArg(input: unknown): string | undefined {
  const pattern = stringField(input, "pattern");
  if (pattern === undefined) return undefined;
  const path = stringField(input, "path");
  return path === undefined ? `"${pattern}"` : `"${pattern}", ${path}`;
}

/** The model a call runs on and where that model came from; a nested call carries neither. */
interface CallModel {
  readonly model?: string;
  readonly modelSource?: string;
}

/** A call that names no model: nothing to show beside the title. */
const NO_MODEL: CallModel = {};

/** ` [model · source]`, ` [model]`, or nothing at all when the call names no model. */
function modelSuffix(model?: string, modelSource?: string): string {
  if (model === undefined) return "";
  return modelSource === undefined ? ` [${model}]` : ` [${model} · ${modelSource}]`;
}

/**
 * The agent a run names, or the built-in general agent when the input names none. An
 * `agent` key the input does carry must be a string: a malformed one is a call the card
 * cannot describe, not an agentless one.
 */
function agentName(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !Reflect.has(input, "agent")) return GENERAL_AGENT_NAME;
  return stringField(input, "agent");
}

function agentArg(input: unknown, call: CallModel): string | undefined {
  const task = stringField(input, "task");
  if (task === undefined) return undefined;
  const agent = agentName(input);
  return agent === undefined ? undefined : `${agent}${modelSuffix(call.model, call.modelSource)}: ${task}`;
}

/** Whether a value is a plain object: an object that is not an array, and not `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An `ask_human` call's question: its non-blank `text`, else the first choice question's `question`. */
function askHumanArg(input: unknown): string | undefined {
  const text = stringField(input, "text");
  const questions = isPlainObject(input) ? input.questions : undefined;
  const first = Array.isArray(questions) ? questions[0] : undefined;
  const asked = text !== undefined && text.trim() !== "" ? text : stringField(first, "question");
  return asked === undefined || asked.trim() === "" ? undefined : asked;
}

/** The argument the call carries, derived per tool; undefined when it carries none. */
function rawArg(name: string, input: unknown, call: CallModel): string | undefined {
  if (PATH_TOOLS.has(name) || SCRATCHPAD_TOOLS.has(name)) return stringField(input, "path");
  if (name === "Bash") return bashArg(input);
  if (name === "Grep") return grepArg(input);
  if (name === "Glob") return stringField(input, "pattern");
  if (name === "Git") return stringField(input, "subcommand");
  if (name === "ask_human") return askHumanArg(input);
  if (name === AGENT_RUN_TOOL) return agentArg(input, call);
  if (name === SKILL_LOAD_TOOL) return stringField(input, "name");
  if (isProviderTool(name)) return providerArg(input);
  return undefined;
}

/** `rawArg`, flattened to one line and elided at `TOOL_ARG_LIMIT` characters. */
function toolArg(name: string, input: unknown, call: CallModel = NO_MODEL): string | undefined {
  const value = rawArg(name, input, call);
  if (value === undefined) return undefined;
  const flat = oneLine(value);
  return flat.length > TOOL_ARG_LIMIT ? `${flat.slice(0, TOOL_ARG_LIMIT)}${ELLIPSIS}` : flat;
}

function toolTone(status: ToolEntry["status"]): ToolCardModel["tone"] {
  if (status === "running") return "running";
  return status === "ok" ? "success" : "danger";
}

function muted(text: string): CardLine {
  return { text, tone: "muted" };
}

/** A nested call, shown the way a top-level card is titled: `Title(arg)`. */
function childLine(child: ToolChild): string {
  const arg = toolArg(child.name, child.input);
  return arg === undefined ? toolTitle(child.name) : `${toolTitle(child.name)}(${arg})`;
}

/** A running agent's children, newest last, with the ones the preview withholds counted. */
function childSummary(children: readonly ToolChild[]): readonly CardLine[] {
  const shown = children.slice(-CHILD_PREVIEW_LINES);
  const lines = shown.map((child) => muted(childLine(child)));
  const withheld = children.length - shown.length;
  return withheld === 0 ? lines : [muted(`+${withheld} more tool uses`), ...lines];
}

/**
 * The summary of a call that has not succeeded: running (an agent's children) or error. A
 * failed card's rows — the error output, its collapsed preview and its withheld count — are
 * `tool-card-error.ts`'s, at the expansion the card is drawn with.
 */
function nonResultSummary(entry: ToolEntry, tone: ToolCardModel["tone"], expanded: boolean): Capped<CardLine> {
  if (tone === "danger") {
    const { shown, hiddenLines } = errorRows(entry.preview, expanded);
    return { shown, hidden: hiddenLines };
  }
  if (tone === "running" && entry.name === AGENT_RUN_TOOL) return { shown: childSummary(entry.children), hidden: 0 };
  return NOTHING;
}

/** One clipped row of a live tail: muted, and one row whatever its length. */
function liveTailLine(text: string): CardLine {
  const kept = text.length > CARD_TAIL_LINE_MAX_CHARS ? text.slice(0, CARD_TAIL_LINE_MAX_CHARS) : text;
  return { text: kept, tone: "muted", clip: true };
}

/**
 * The live tail of a running Bash call — its newest `CARD_TAIL_LINES` lines, each a clipped
 * muted row — or undefined for every other entry, and for one whose tail has no lines yet.
 * Only `Bash` shows a tail: `RunCommand` runs nax's own commands, which report nothing live.
 */
function liveTailSummary(entry: ToolEntry): Capped<CardLine> | undefined {
  if (entry.name !== "Bash" || entry.status !== "running") return undefined;
  const lines = entry.liveTail;
  if (lines === undefined || lines.length === 0) return undefined;
  return { shown: lines.slice(-CARD_TAIL_LINES).map(liveTailLine), hidden: 0 };
}

/** Lines a card would show but withholds, and the count of the ones a collapse leaves out. */
interface Capped<T> {
  readonly shown: readonly T[];
  readonly hidden: number;
}

const NOTHING: Capped<never> = { shown: [], hidden: 0 };

/** The first `limit` items with the rest counted; an expanded card keeps every item. */
function capped<T>(items: readonly T[], limit: number, expanded: boolean): Capped<T> {
  if (expanded || items.length <= limit) return { shown: items, hidden: 0 };
  return { shown: items.slice(0, limit), hidden: items.length - limit };
}

function plain(text: string): CardLine {
  return { text, tone: "plain" };
}

/** The result text a tool reported; an unreported preview is the empty string. */
function previewText(entry: ToolEntry): string {
  return entry.preview ?? "";
}

/** A text's lines; a blank one has none. */
function textLines(text: string): readonly string[] {
  return contentLines(text);
}

/** The preview's lines, marker and all — for the summaries that do not read the result body. */
function previewLines(entry: ToolEntry): readonly string[] {
  return textLines(previewText(entry));
}

/**
 * A card's result: the marker-free `body`, the `marker` it carried (absent when it carried
 * none), and whether the result was cut short — by a marker line, or by the preview filling
 * the byte cap, which leaves no marker to read. See `result-truncation.ts` for why a card
 * reads the body rather than the preview.
 */
interface CardResult {
  readonly body: string;
  readonly marker?: TruncationMarker;
  readonly truncated: boolean;
}

/** The result a card reads: marker-free, and saying whether nax-agent cut it short. */
function resultOf(entry: ToolEntry): CardResult {
  const preview = previewText(entry);
  const split = splitTruncationMarker(preview);
  return {
    body: split.body,
    marker: split.marker,
    truncated: split.marker !== undefined || filledPreviewCap(preview),
  };
}

/** The one row a truncated result ends with; nothing when the result was kept whole. */
function truncationTail(result: CardResult): readonly CardLine[] {
  return result.truncated ? [muted(truncationRow(result.marker))] : [];
}

/** What a tool with no result text of its own reports: its first body line, or `Done`. */
function textSummary(entry: ToolEntry): Capped<CardLine> {
  return { shown: [muted(firstNonEmptyLine(resultOf(entry).body) ?? DONE)], hidden: 0 };
}

/**
 * A result whose whole text was the marker: `Done` for the body that is left, then the
 * truncation row saying what became of the rest.
 */
function emptyResult(result: CardResult): Capped<CardLine> {
  return { shown: [muted(DONE), ...truncationTail(result)], hidden: 0 };
}

/**
 * Whether a provider tool's result reads as fields: every provider tool except the two whose
 * cards already summarise a result of their own — the Agent card and the Skill card.
 */
function showsResultFields(name: string): boolean {
  return isProviderTool(name) && name !== AGENT_RUN_TOOL && name !== SKILL_LOAD_TOOL;
}

/** One row of a result summary: plain, and clipped to a single row while the card is collapsed. */
function resultRow(text: string, expanded: boolean): CardLine {
  return expanded ? plain(text) : { text, tone: "plain", clip: true };
}

/**
 * The first `limit` result lines, each clipped while the card is collapsed, then the
 * truncation row when nax-agent cut the result short. The truncation row is muted and
 * unclipped, and `hidden` never counts it: it is not a line of the result.
 */
function resultRows(result: CardResult, lines: readonly string[], limit: number, expanded: boolean): Capped<CardLine> {
  const rows = capped(lines, limit, expanded);
  return {
    shown: [...rows.shown.map((text) => resultRow(text, expanded)), ...truncationTail(result)],
    hidden: rows.hidden,
  };
}

/**
 * A provider tool's result: its fields (or, for a result that is not JSON, the fields a repair
 * recovers from it, and then its own lines — see `provider-result-lines.ts`), the first
 * `PROVIDER_PREVIEW_LINES` of them while collapsed. Every collapsed row is clipped, so a long
 * minified line ends in an ellipsis instead of growing the card by a paragraph; expanded, every
 * line is drawn whole and a wide one wraps, and a field's all-scalar array reads one item per
 * row. A result nax-agent cut short ends with the truncation row, and one that held nothing but
 * the marker keeps `Done` before it.
 */
function providerSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const result = resultOf(entry);
  const lines = providerResultLines(result.body, { truncated: result.truncated, expanded });
  if (lines.length === 0) return emptyResult(result);
  return resultRows(result, lines, PROVIDER_PREVIEW_LINES, expanded);
}

/**
 * A Grep or Glob result: its lines as they came, so a card never counts matches, groups them
 * by file or splits a directory line per basename. Collapsed, only the non-blank lines are
 * drawn — the first `SEARCH_PREVIEW_LINES` of them, each clipped to a single row — and the
 * rest counted; a blank line is never drawn and never counted, so Grep's caveat line simply
 * leads the preview and the blank after it is skipped. Expanded, every content line is drawn
 * whole, inner blanks kept. A result with no line of content says `Done` like a provider
 * card's, and a result nax-agent cut short ends with the truncation row.
 */
function searchSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const result = resultOf(entry);
  const lines = textLines(result.body);
  const drawn = expanded ? lines : lines.filter((line) => line.trim() !== "");
  if (drawn.length === 0) return emptyResult(result);
  return resultRows(result, drawn, SEARCH_PREVIEW_LINES, expanded);
}

function editSummary(entry: ToolEntry): Capped<CardLine> {
  const path = stringField(entry.input, "path");
  const oldText = stringField(entry.input, "old_string");
  const newText = stringField(entry.input, "new_string");
  if (path === undefined || oldText === undefined || newText === undefined) return textSummary(entry);
  const counts = `+${lineCount(newText)} -${lineCount(oldText)}`;
  return { shown: [muted(`Updated ${path} (${counts})`)], hidden: 0 };
}

function writeSummary(entry: ToolEntry): Capped<CardLine> {
  const path = stringField(entry.input, "path");
  const content = stringField(entry.input, "content");
  if (path === undefined || content === undefined) return textSummary(entry);
  return { shown: [muted(`Wrote ${linesLabel(lineCount(content))} to ${path}`)], hidden: 0 };
}

/** `1 line`, `2 lines`; `suffix` marks a floor count (`40+ lines`). */
function linesLabel(count: number, suffix = ""): string {
  return `${count}${suffix} ${count === 1 ? "line" : "lines"}`;
}

/** The text result `imageLabel` (nax-agent `read-image.ts`) gives an image Read: mime, optional WxH, byte count. */
const IMAGE_LABEL = /^\[image: (image\/[\w.+-]+)(?: (\d+)x(\d+))?, (\d+) bytes\]$/;

/** The image summary of a Read whose whole result is an `imageLabel`, or `undefined` for any other text. */
function imageReadSummary(preview: string): string | undefined {
  const match = IMAGE_LABEL.exec(preview.trim());
  if (match === null) return undefined;
  const [, mimeType, width, height, bytes] = match;
  if (mimeType === undefined || bytes === undefined) return undefined;
  const pixels = width === undefined || height === undefined ? {} : { width: Number(width), height: Number(height) };
  return `image · ${describeImageParts({ mimeType, ...pixels, bytes: Number(bytes) })}`;
}

/**
 * `<verb> N lines` over `counted`, with `+` when `preview` filled the result byte cap (more was
 * cut). Read and Skill share it so their counts cannot drift.
 */
function countedLines(verb: string, counted: string, preview: string): CardLine {
  return muted(`${verb} ${linesLabel(lineCount(counted), filledPreviewCap(preview) ? "+" : "")}`);
}

function readSummary(entry: ToolEntry): Capped<CardLine> {
  const preview = previewText(entry);
  const image = imageReadSummary(preview);
  if (image !== undefined) return { shown: [muted(`Read ${image}`)], hidden: 0 };
  return { shown: [countedLines("Read", preview, preview)], hidden: 0 };
}

/** What separates the skill provider's base-directory header from the skill body. */
const SKILL_HEADER_END = "\n\n";

/**
 * A loaded skill's text without the base-directory header the model needs and a reader does not.
 * Only a skill body carries the header: a reference-file load (`file` set) is counted as it is.
 * A header the byte cap cut short leaves no body, so the card says Done.
 */
function skillBody(entry: ToolEntry, preview: string): string {
  if (stringField(entry.input, "file") !== undefined || !preview.startsWith(SKILL_BASE_DIR_PREFIX)) return preview;
  const end = preview.indexOf(SKILL_HEADER_END);
  return end === -1 ? "" : preview.slice(end + SKILL_HEADER_END.length);
}

/** A Skill card reports how much it loaded, never the base-directory line its result starts with. */
function skillSummary(entry: ToolEntry): Capped<CardLine> {
  const preview = previewText(entry);
  const body = skillBody(entry, preview);
  if (body.trim() === "") return { shown: [muted(DONE)], hidden: 0 };
  return { shown: [countedLines("Loaded", body, preview)], hidden: 0 };
}

/** Collapsed result rows, or the expanded command followed by all result rows. */
function bashSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const commandRows = expanded ? bashCommandRowsFor(entry) : [];
  const result = resultOf(entry);
  const lines = textLines(result.body);
  if (lines.length === 0 && result.body !== "" && result.body.trim() === "") {
    return { shown: [...commandRows, ...truncationTail(result)], hidden: 0 };
  }
  if (lines.length === 0) return withCommandRows(commandRows, emptyResult(result));
  return withCommandRows(commandRows, resultRows(result, lines, BASH_PREVIEW_LINES, expanded));
}

/** The whole command for an expanded card, muted; an input without a string `command` adds none. */
function bashCommandRowsFor(entry: ToolEntry): readonly CardLine[] {
  const command = stringField(entry.input, "command");
  return command === undefined ? [] : bashCommandRows(command).map(muted);
}

/** A Bash card's summary behind its command rows; the withheld count stays the result lines'. */
function withCommandRows(commandRows: readonly CardLine[], summary: Capped<CardLine>): Capped<CardLine> {
  return commandRows.length === 0 ? summary : { shown: [...commandRows, ...summary.shown], hidden: summary.hidden };
}

/** An ask_human result is the answer text itself, with a bounded collapsed preview. */
function askHumanSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const lines = previewLines(entry);
  if (lines.length === 0) return textSummary(entry);
  return capped(lines.map(muted), ASK_PREVIEW_LINES, expanded);
}

/**
 * Whole seconds between two timestamps; a missing end or an unparseable pair counts as
 * none. Exported because `layout.ts` measures a thinking entry's duration the same way.
 */
export function secondsBetween(startedAt: string, endedAt: string | undefined): number {
  const start = Date.parse(startedAt);
  const end = endedAt === undefined ? start : Date.parse(endedAt);
  const seconds = Math.floor((end - start) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/**
 * A finished agent card states its outcome, then the answer the subagent returned. A replayed
 * entry has no children or measured span to report, so it says `Done` and invents no counts.
 */
function agentSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const answer = agentAnswerRows(entry.preview, expanded);
  const span = formatDuration(secondsBetween(entry.startedAt, entry.endedAt) * MILLIS_PER_SECOND);
  const done = muted(entry.replayed === true ? DONE : `${DONE} (${entry.children.length} tool uses · ${span})`);
  if (!expanded) return { shown: [done, ...answer.shown], hidden: answer.hiddenLines + entry.children.length };
  const children = entry.children.map((item) => muted(childLine(item)));
  return { shown: [done, ...children, ...answer.shown], hidden: 0 };
}

/** `done/total done` from recorded input; `cleared` for none, `updated` when unreadable. */
function todoSummary(entry: ToolEntry): Capped<CardLine> {
  const items = isPlainObject(entry.input) ? entry.input.items : undefined;
  if (!Array.isArray(items)) return { shown: [muted("updated")], hidden: 0 };
  if (items.length === 0) return { shown: [muted("cleared")], hidden: 0 };
  const done = items.filter((item) => stringField(item, "status") === "completed").length;
  return { shown: [muted(`${done}/${items.length} done`)], hidden: 0 };
}

function okSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  switch (entry.name) {
    case "Edit":
      return editSummary(entry);
    case "Write":
      return writeSummary(entry);
    case "Read":
      return readSummary(entry);
    case "Delete":
      return { shown: [muted(deletedSummaryText(previewText(entry)) ?? DONE)], hidden: 0 };
    case "Bash":
      return bashSummary(entry, expanded);
    case "Grep":
    case "Glob":
      return searchSummary(entry, expanded);
    case "ask_human":
      return askHumanSummary(entry, expanded);
    case AGENT_RUN_TOOL:
      return agentSummary(entry, expanded);
    case SKILL_LOAD_TOOL:
      return skillSummary(entry);
    case TODO_TOOL:
      return todoSummary(entry);
    default:
      return showsResultFields(entry.name) ? providerSummary(entry, expanded) : textSummary(entry);
  }
}

/** Only a finished Edit has a diff: a Write shows what it wrote, not the file it replaced. */
function okDiff(entry: ToolEntry, expanded: boolean): Capped<DiffLine> {
  if (entry.name !== "Edit") return NOTHING;
  const oldText = stringField(entry.input, "old_string");
  const newText = stringField(entry.input, "new_string");
  if (oldText === undefined || newText === undefined) return NOTHING;
  return capped(diffLines(oldText, newText), DIFF_PREVIEW_LINES, expanded);
}

/** The card for one tool entry. `expanded` lifts the line caps and widens the ok summary. */
export function toolCardModel(entry: ToolEntry, options: { expanded: boolean }): ToolCardModel {
  const arg = toolArg(entry.name, entry.input, entry);
  const tone = toolTone(entry.status);
  const succeeded = tone === "success";
  const summary = succeeded
    ? okSummary(entry, options.expanded)
    : (liveTailSummary(entry) ?? nonResultSummary(entry, tone, options.expanded));
  const diff = succeeded ? okDiff(entry, options.expanded) : NOTHING;
  // The layout folds this row into the hidden-lines row, so a cut-short collapsed card ends
  // with one more-row. Read off the summary the card built, so no summary has to report it.
  const result = resultOf(entry);
  const last = summary.shown.at(-1);
  const foldsTruncation = result.truncated && last?.tone === "muted" && last.text === truncationRow(result.marker);
  return {
    title: toolTitle(entry.name),
    ...(arg === undefined ? {} : { arg }),
    tone,
    ...(COMMAND_TOOLS.has(entry.name) && entry.sandbox !== undefined ? { sandbox: entry.sandbox } : {}),
    summary: summary.shown,
    diff: diff.shown,
    hiddenLines: summary.hidden + diff.hidden,
    ...(foldsTruncation ? { endsInTruncationRow: true } : {}),
  };
}
