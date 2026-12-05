/**
 * Tool cards — the pure model behind one transcript tool row: its title, its
 * one-line argument, its tone, its summary lines and (for an Edit) its diff.
 *
 * The model carries no colour and no glyph: `CardLine.tone` names an intent and
 * the layout (`layout.ts`) maps it to a theme token, so the same card renders on
 * a light terminal, a 16-colour terminal or with colour off.
 */
import { TOOL_RESULT_PREVIEW_BYTES } from "@nathapp/nax-agent";
import { GENERAL_AGENT_NAME } from "@/chat";
import { describeImageParts } from "@/chat/images";
import { SKILL_BASE_DIR_PREFIX } from "@/resources";
import { formatDuration } from "./duration";
import { resultFieldLines } from "./tool-result-fields";
import { isProviderTool, providerToolTitle } from "./tool-titles";
import type { ToolChild, TranscriptEntry } from "./transcript-model";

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

export interface DiffLine {
  readonly sign: "-" | "+" | " ";
  readonly text: string;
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
}

/** Longest argument shown beside a tool's title; the rest is elided. */
export const TOOL_ARG_LIMIT = 60;
/** A collapsed Bash result shows this many preview lines. */
export const BASH_PREVIEW_LINES = 3;
/** A collapsed ask_human result shows this many answer lines. */
export const ASK_PREVIEW_LINES = 4;
/** A collapsed provider tool result shows this many field (or raw result) lines. */
export const PROVIDER_PREVIEW_LINES = 3;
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
const TITLES: ReadonlyMap<string, string> = new Map([
  ["ask_human", "Asked"],
  [AGENT_RUN_TOOL, "Agent"],
  [SKILL_LOAD_TOOL, "Skill"],
  [TODO_TOOL, "Todo"],
]);
/** The only tools whose card says where the command ran: Bash and the Exec branch of RunCommand. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "RunCommand"]);
const FAILED = "failed";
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

/** The first line of a multi-line value, or the value itself when it has one. */
function firstLine(value: string | undefined): string | undefined {
  return value?.split(/\r\n|[\r\n]/)[0];
}

/**
 * A text's lines: one trailing newline is taken off (a file's final line break does
 * not open an empty last line), and an empty text has none.
 */
function splitLines(text: string): readonly string[] {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body === "" ? [] : body.split("\n");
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

/** One field's value as the card's argument, or undefined when it does not read as one. */
function fieldArg(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value;
}

/**
 * A provider tool's argument: the value of its input's first own field, in key order, that
 * reads as one — a non-blank string or a finite number, written as its decimal text. A call
 * whose input is not a plain object, and one with no such field, carries no argument.
 */
function providerArg(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  for (const value of Object.values(input)) {
    const arg = fieldArg(value);
    if (arg !== undefined) return arg;
  }
  return undefined;
}

/** The argument the call carries, derived per tool; undefined when it carries none. */
function rawArg(name: string, input: unknown, call: CallModel): string | undefined {
  if (PATH_TOOLS.has(name)) return stringField(input, "path");
  if (name === "Bash") return firstLine(stringField(input, "command"));
  if (name === "Grep") return grepArg(input);
  if (name === "Glob") return stringField(input, "pattern");
  if (name === "Git") return stringField(input, "subcommand");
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

function danger(text: string): CardLine {
  return { text, tone: "danger" };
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

/** The first line with content in it; undefined when the text is empty or blank. */
function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  for (const line of text.split(/\r\n|[\r\n]/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

/** The summary of a call that has not succeeded: running (an agent's children) or error. */
function nonResultSummary(entry: ToolEntry, tone: ToolCardModel["tone"]): readonly CardLine[] {
  if (tone === "danger") return [danger(firstNonEmptyLine(entry.preview) ?? FAILED)];
  if (tone === "running" && entry.name === AGENT_RUN_TOOL) return childSummary(entry.children);
  return [];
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

/** The preview's lines; a missing or blank preview has none. */
function previewLines(entry: ToolEntry): readonly string[] {
  const text = previewText(entry);
  return text.trim() === "" ? [] : splitLines(text);
}

/** What a tool with no result text of its own reports: its first preview line, or `Done`. */
function textSummary(entry: ToolEntry): Capped<CardLine> {
  return { shown: [muted(firstNonEmptyLine(entry.preview) ?? DONE)], hidden: 0 };
}

/**
 * Whether a provider tool's result reads as fields: every provider tool except the two whose
 * cards already summarise a result of their own — the Agent card and the Skill card.
 */
function showsResultFields(name: string): boolean {
  return isProviderTool(name) && name !== AGENT_RUN_TOOL && name !== SKILL_LOAD_TOOL;
}

/** A provider result's lines: its fields when the text is JSON, otherwise the result's own lines. */
function providerResultLines(entry: ToolEntry): readonly string[] {
  return resultFieldLines(previewText(entry)) ?? previewLines(entry);
}

/** One row of a provider result: plain, and one row whatever its length while collapsed. */
function providerRow(text: string, expanded: boolean): CardLine {
  return expanded ? plain(text) : { text, tone: "plain", clip: true };
}

/**
 * A provider tool's result: its fields (or, for a result that is not JSON, its own lines), the
 * first `PROVIDER_PREVIEW_LINES` of them while collapsed. Every collapsed row is clipped, so a
 * long minified line ends in an ellipsis instead of growing the card by a paragraph; expanded,
 * every line is drawn whole and a wide one wraps. A result with no lines at all keeps the
 * neutral summary every other tool reports.
 */
function providerSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const lines = providerResultLines(entry);
  if (lines.length === 0) return textSummary(entry);
  const rows = capped(lines, PROVIDER_PREVIEW_LINES, expanded);
  return { shown: rows.shown.map((text) => providerRow(text, expanded)), hidden: rows.hidden };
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

/** `+` marks a preview that filled the byte cap nax-agent applies, so its count is a floor. */
/**
 * `<verb> N lines` over `counted`, with `+` when `preview` filled the result byte cap (more was cut).
 * Read and Skill share it so their counts cannot drift.
 */
function countedLines(verb: string, counted: string, preview: string): CardLine {
  const filledCap = Buffer.byteLength(preview, "utf8") >= TOOL_RESULT_PREVIEW_BYTES;
  return muted(`${verb} ${linesLabel(lineCount(counted), filledCap ? "+" : "")}`);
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

function bashSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const lines = previewLines(entry);
  if (lines.length === 0) return textSummary(entry);
  return capped(lines.map(plain), BASH_PREVIEW_LINES, expanded);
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
 * A finished agent card states its outcome; collapsed it withholds the children (the
 * layout advertises them through `hiddenLines`), expanded it lists them after the summary.
 */
function agentSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  const span = formatDuration(secondsBetween(entry.startedAt, entry.endedAt) * MILLIS_PER_SECOND);
  const done = muted(`${DONE} (${entry.children.length} tool uses · ${span})`);
  if (!expanded) return { shown: [done], hidden: entry.children.length };
  return { shown: [done, ...entry.children.map((item) => muted(childLine(item)))], hidden: 0 };
}

/** `Todo · done/total` from the call's recorded input; `cleared` for none, `updated` when unreadable. */
function todoSummary(entry: ToolEntry): Capped<CardLine> {
  const items = isPlainObject(entry.input) ? entry.input.items : undefined;
  if (!Array.isArray(items)) return { shown: [muted("Todo · updated")], hidden: 0 };
  if (items.length === 0) return { shown: [muted("Todo · cleared")], hidden: 0 };
  const done = items.filter((item) => stringField(item, "status") === "completed").length;
  return { shown: [muted(`Todo · ${done}/${items.length}`)], hidden: 0 };
}

function okSummary(entry: ToolEntry, expanded: boolean): Capped<CardLine> {
  switch (entry.name) {
    case "Edit":
      return editSummary(entry);
    case "Write":
      return writeSummary(entry);
    case "Read":
      return readSummary(entry);
    case "Bash":
      return bashSummary(entry, expanded);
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

/** How many lines the two texts share at their start. */
function commonPrefixLength(oldLines: readonly string[], newLines: readonly string[]): number {
  let shared = 0;
  while (shared < oldLines.length && shared < newLines.length && oldLines[shared] === newLines[shared]) {
    shared += 1;
  }
  return shared;
}

/** How many lines the two texts share at their end, counting only what the prefix left over. */
function commonSuffixLength(oldLines: readonly string[], newLines: readonly string[], prefix: number): number {
  let shared = 0;
  while (
    shared < oldLines.length - prefix &&
    shared < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - shared] === newLines[newLines.length - 1 - shared]
  ) {
    shared += 1;
  }
  return shared;
}

function diffLine(sign: DiffLine["sign"], text: string): DiffLine {
  return { sign, text };
}

/**
 * A line diff of two texts: the lines they share at the start and at the end stay
 * context, and between them the old text's remaining lines (removed) precede the new
 * text's (added). Edit carries no start line, so the diff is the replacement text
 * against the text it replaced rather than a marked-up file.
 */
export function diffLines(oldText: string, newText: string): readonly DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const prefix = commonPrefixLength(oldLines, newLines);
  const suffix = commonSuffixLength(oldLines, newLines, prefix);
  const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
  const newChanged = newLines.slice(prefix, newLines.length - suffix);
  return [
    ...oldLines.slice(0, prefix).map((text) => diffLine(" ", text)),
    ...oldChanged.map((text) => diffLine("-", text)),
    ...newChanged.map((text) => diffLine("+", text)),
    ...oldLines.slice(oldLines.length - suffix).map((text) => diffLine(" ", text)),
  ];
}

/** The card for one tool entry. `expanded` lifts the line caps and widens the ok summary. */
export function toolCardModel(entry: ToolEntry, options: { expanded: boolean }): ToolCardModel {
  const arg = toolArg(entry.name, entry.input, entry);
  const tone = toolTone(entry.status);
  const succeeded = tone === "success";
  const summary = succeeded
    ? okSummary(entry, options.expanded)
    : (liveTailSummary(entry) ?? { shown: nonResultSummary(entry, tone), hidden: 0 });
  const diff = succeeded ? okDiff(entry, options.expanded) : NOTHING;
  return {
    title: toolTitle(entry.name),
    ...(arg === undefined ? {} : { arg }),
    tone,
    ...(COMMAND_TOOLS.has(entry.name) && entry.sandbox !== undefined ? { sandbox: entry.sandbox } : {}),
    summary: summary.shown,
    diff: diff.shown,
    hiddenLines: summary.hidden + diff.hidden,
  };
}
