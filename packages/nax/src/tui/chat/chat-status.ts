/**
 * The chat turn status as data: what the turn is doing right now, how long it has run and how many tokens it has
 * spent. `reduceTurnStatus` folds a session event stream into it; `shortModel` and `formatTokens` are the display
 * helpers the footer and the working line share (US-016). `footerModel` composes the screen's one-line footer from a
 * host state, that status and the hint the screen offers (US-017); `workingLine` turns the same status into the
 * animated line the screen redraws every `WORKING_TICK_MS`, and `headerLines` composes the three rows above the
 * transcript (US-018). The footer's role-tagged segmentation, which a fitter drops one role at a time, lives in
 * `footer-segments.ts` (US-001); the job and background-task ledger `footerModel` draws lives in `job-strip.ts` and
 * is re-exported here; this module supplies the spans the footer is built from.
 *
 * Everything here is pure: a status the event does not change is returned as the same object.
 */
import { parseModelSpec, type SessionEvent } from "@nathapp/nax-agent";
import { acpModelLabel, type ChatHostState, type ChatMode, isChatAcpModel, sessionTitleText } from "@/chat";
import { contextSpan, formatTokens } from "./context-span";
import { formatDuration } from "./duration";
import { type FooterJob, type FooterTask, formatJobStrip, stripSpan } from "./job-strip";
import { resolveWidth, singleRow } from "./layout-lines";
import { displayWidth, type Span, type StyledLine } from "./styled-line";
import { type ChatColorToken, type ChatGlyphs, resolveChatTheme } from "./theme";
import { toolTitle } from "./tool-card";
import { elideSpansEnd, spansWidth } from "./wrap";

/** What the turn is doing. Only meaningful while `running`. */
export type TurnPhase = "thinking" | "writing" | "tool" | "approval" | "compacting" | "retrying";

export { formatTokens, formatWindow } from "./context-span";
export { type FooterJob, type FooterTask, formatJobStrip, stripSpan } from "./job-strip";

export interface TurnStatus {
  readonly running: boolean;
  readonly startedAt?: string;
  readonly phase: TurnPhase;
  readonly toolName?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly streamedChars: number;
  /** Reported context occupancy, or native input + caches; survives turn_end. */
  readonly contextTokens?: number;
  /** Window supplied with an authoritative context reading (ACP). */
  readonly contextWindow?: number;
}

/** No turn has run. `phase` is only read while `running`, so its value here is inert. */
export const IDLE_STATUS: TurnStatus = {
  running: false,
  phase: "thinking",
  inputTokens: 0,
  outputTokens: 0,
  streamedChars: 0,
};

const THINKING: TurnPhase = "thinking";
const WRITING: TurnPhase = "writing";
const TOOL: TurnPhase = "tool";
const APPROVAL: TurnPhase = "approval";
const COMPACTING: TurnPhase = "compacting";
const RETRYING: TurnPhase = "retrying";

const CHARS_PER_ESTIMATED_TOKEN = 4;

/** Footer columns reserved for the model name alone, excluding its effort suffix. */
const SHORT_MODEL_MAX = 24;
const ELLIPSIS = "…";
/** The separator in a model's provider-qualified name and in a path. */
const PATH_SEPARATOR = "/";

type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

function stringField(source: unknown, field: string): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const value = Reflect.get(source, field);
  return typeof value === "string" ? value : undefined;
}

/**
 * A nested call is tagged with the running agent's task; its events do not drive the turn
 * status, and its `turn_end` is not the turn's own — the queue drains on the top-level one.
 */
export function isSubagentEvent(event: SessionEvent): boolean {
  return stringField(event.metadata, "subagentTask") !== undefined;
}

/** The status in `phase`; the tool name is set when one is given and cleared otherwise. */
function inPhase(status: TurnStatus, phase: TurnPhase, toolName?: string): TurnStatus {
  return { ...status, phase, toolName };
}

function applyTurnStart(status: TurnStatus, event: EventOf<"turn_start">): TurnStatus {
  const started: TurnStatus = {
    ...(status.contextWindow === undefined ? {} : { contextWindow: status.contextWindow }),
    running: true,
    startedAt: event.at,
    phase: THINKING,
    inputTokens: 0,
    outputTokens: 0,
    streamedChars: 0,
  };
  return status.contextTokens === undefined ? started : { ...started, contextTokens: status.contextTokens };
}

function applyUsage(status: TurnStatus, event: EventOf<"usage">): TurnStatus {
  return {
    ...status,
    inputTokens: status.inputTokens + event.inputTokens,
    outputTokens: status.outputTokens + event.outputTokens,
    streamedChars: 0,
    contextTokens:
      status.contextWindow === undefined
        ? event.inputTokens + (event.cacheRead ?? 0) + (event.cacheWrite ?? 0)
        : status.contextTokens,
  };
}

/**
 * Folds one session event into the turn status. An event whose `metadata.subagentTask`
 * is set is a nested call's, so it leaves the status alone — returning the input object.
 */
export function reduceTurnStatus(status: TurnStatus, event: SessionEvent): TurnStatus {
  if (isSubagentEvent(event)) return status;
  switch (event.type) {
    case "turn_start":
      return applyTurnStart(status, event);
    case "thinking_delta":
      return { ...inPhase(status, THINKING), streamedChars: status.streamedChars + event.text.length };
    case "text_delta":
      return { ...inPhase(status, WRITING), streamedChars: status.streamedChars + event.text.length };
    case "tool_input_delta":
      return { ...inPhase(status, WRITING), streamedChars: status.streamedChars + event.chars };
    case "tool_call":
      return inPhase(status, TOOL, event.name);
    case "tool_result":
      return inPhase(status, THINKING);
    case "approval_requested":
      return event.answerable === false ? status : inPhase(status, APPROVAL);
    case "approval_resolved":
      return inPhase(status, THINKING);
    case "compaction":
      return inPhase(status, COMPACTING);
    case "stream_reset":
      return { ...inPhase(status, RETRYING), streamedChars: 0 };
    case "context_usage":
      return { ...status, contextTokens: event.used, contextWindow: event.size };
    case "usage":
      return applyUsage(status, event);
    case "turn_end":
      return { ...status, running: false };
    default:
      return status;
  }
}

/**
 * Display parts retain even unknown effort levels without treating their text as a path.
 * An ACP brain is named by its agent label (`Codex · gpt-5.5`), never as a path.
 */
function modelParts(raw: string): { name: string; suffix: string } {
  if (isChatAcpModel(raw)) {
    const { model: name, effort } = parseModelSpec(acpModelLabel(raw));
    return { name, suffix: effort === undefined ? "" : `[${effort}]` };
  }
  const { model, effort } = parseModelSpec(raw);
  return {
    name: model.slice(model.lastIndexOf(PATH_SEPARATOR) + 1),
    suffix: effort === undefined ? "" : `[${effort}]`,
  };
}

/** The model without its provider prefix: at most 24 name columns, plus the whole suffix. */
export function shortModel(model: string): string {
  const { name, suffix } = modelParts(model);
  return `${elideEnd(name, SHORT_MODEL_MAX, ELLIPSIS)}${suffix}`;
}

const SEPARATOR = " · ";
const SANDBOX_OFF = "sandbox off";
const SANDBOX_UNAVAILABLE = "sandbox unavailable";

/** The hints with text of their own; `copied` and `layer` compose theirs from a caller's value. */
type FixedHint =
  | "quit"
  | "discard"
  | "widening"
  | "clear"
  | "busy"
  | "queued"
  | "background"
  | "backgroundTmux"
  | "expanded"
  | "idle";

/** The gesture the footer offers, in precedence order; only one is ever shown. */
export type FooterHint = FixedHint | "copied" | "layer";

/**
 * How each hint's text splits: the gesture it offers, and the extra keybinding that follows it
 * when it names a second one. A fitter drops the extra before the gesture, so the split lives
 * here, with the wording, rather than being recovered from the drawn text.
 */
const HINT_PARTS: Readonly<Record<FixedHint, { readonly gesture: string; readonly extra?: string }>> = {
  quit: { gesture: "press ctrl-c again to quit" },
  discard: { gesture: "Ctrl+C again to discard" }, // the idle screen's warning, over a draft.
  widening: { gesture: "Shift+Tab again for full" }, // what the confirming press would widen to (US-003).
  clear: { gesture: "esc again to clear" },
  busy: { gesture: "esc to interrupt" },
  queued: { gesture: "esc to interrupt", extra: "up to edit queued · ctrl+s to send now" },
  background: { gesture: "esc to interrupt", extra: "ctrl+b to background" },
  backgroundTmux: { gesture: "esc to interrupt", extra: "ctrl+b ctrl+b to background" },
  expanded: { gesture: "ctrl+o to collapse" },
  idle: { gesture: "/ commands", extra: "shift+tab to cycle" },
};

/** The hint's own spans; `copied` and `layer` read their text from the caller. */
export function hintSpans(
  hint: FooterHint,
  copiedChars = 0,
  layerHint = "",
): { readonly gesture: Span; readonly extra?: Span } {
  const fixed = hint === "copied" || hint === "layer" ? undefined : HINT_PARTS[hint];
  const gestureText = fixed?.gesture ?? (hint === "copied" ? `copied ${copiedChars} chars` : layerHint);
  const color: ChatColorToken = hint === "quit" || hint === "discard" ? "warning" : "muted";
  const gesture: Span = { text: gestureText, color };
  return fixed?.extra === undefined ? { gesture } : { gesture, extra: { text: fixed.extra, color } };
}

/**
 * The hint's text as one span: the gesture, then its extra. The unfitted footer draws the idle
 * hint's extra alone, since the `/ commands` gesture exists only in the fitted footer.
 */
function hintSpan(hint: FooterHint, copiedChars = 0, layerHint = ""): Span {
  const { gesture, extra } = hintSpans(hint, copiedChars, layerHint);
  if (hint === "idle") return extra ?? gesture;
  return {
    text: extra === undefined ? gesture.text : `${gesture.text}${SEPARATOR}${extra.text}`,
    color: gesture.color,
  };
}

const COST_DECIMALS = 2;
const COST_PREFIX = "$";

/**
 * Glyphs a model composes with when its caller passes none: the default Unicode set, taken
 * from the theme SSOT rather than spelled as literals. A screen that draws the line with a
 * resolved theme passes that theme's glyphs in, so an ASCII or a differently-glyphed terminal
 * reaches the header and the footer too — `StyledLineView` substitutes colours, not glyphs.
 */
export const GLYPHS = resolveChatTheme({ env: {}, colorLevel: 0 }).glyphs;

/** The mode's label without its glyph: the footer draws it, the header states it. */
function modeLabel(mode: ChatMode): string {
  return mode === "full" ? "full" : "guarded";
}

/** One mode as the segment draws it: its glyph and its label. */
function modeText(mode: ChatMode, glyphs: ChatGlyphs): string {
  return `${mode === "full" ? glyphs.modeFull : glyphs.modeGuarded} ${modeLabel(mode)}`;
}

/** How a mode still waiting for the turn to end reads after the mode the session has now. */
const QUEUED_ARROW = " -> ";
const QUEUED_SUFFIX = " after turn";

/**
 * The mode segment: the session's mode, then — while a mode switch waits for the running turn
 * to end — the mode it will switch to. A queued switch that queues the mode the session already
 * has draws nothing extra, so the segment stays today's own. `danger` marks either side of the
 * transition being `full`, since that is the mode a reader most needs to see before it lands.
 */
export function modeSpan(state: ChatHostState, glyphs: ChatGlyphs, queuedMode?: ChatMode): Span {
  const current = modeText(state.mode, glyphs);
  if (queuedMode === undefined || queuedMode === state.mode) {
    return { text: current, color: state.mode === "full" ? "danger" : "muted" };
  }
  const transition = `${current}${QUEUED_ARROW}${modeText(queuedMode, glyphs)}${QUEUED_SUFFIX}`;
  const full = state.mode === "full" || queuedMode === "full";
  return { text: transition, color: full ? "danger" : "muted" };
}

/** A sandbox nobody can rely on is a warning; one that is off is only a muted fact. */
export function sandboxSpan(sandbox: ChatHostState["sandbox"]): Span | undefined {
  if (sandbox?.kind === "available") return undefined;
  if (sandbox?.kind === "unavailable") {
    return { text: `${SEPARATOR}${SANDBOX_UNAVAILABLE}`, color: "warning" };
  }
  return { text: `${SEPARATOR}${SANDBOX_OFF}`, color: "muted" };
}

function leftLine(input: {
  state: ChatHostState;
  hint: FooterHint;
  glyphs: ChatGlyphs;
  copiedChars?: number;
  layerHint?: string;
  queuedMode?: ChatMode;
}): StyledLine {
  const { state, hint, glyphs, copiedChars, layerHint, queuedMode } = input;
  if (hint === "quit" || hint === "discard") return [hintSpan(hint)];
  const sandbox = sandboxSpan(state.sandbox);
  const gesture = hintSpan(hint, copiedChars, layerHint);
  const spans: Span[] = [modeSpan(state, glyphs, queuedMode), { text: SEPARATOR, color: "muted" }, gesture];
  return sandbox === undefined ? spans : [...spans, sandbox];
}

export function costSpan(state: ChatHostState): Span {
  const cost = (state.meta.costUsd ?? 0).toFixed(COST_DECIMALS);
  return { text: `${SEPARATOR}${COST_PREFIX}${cost}`, color: "muted" };
}

/** The web-exposure marker and successful-search count, once the session has read web content. */
export function webSpan(state: ChatHostState): Span | undefined {
  const web = state.meta.web;
  if (web?.exposedAt === undefined || web.exposedAt === null) return undefined;
  const searches = web.searches > 0 ? ` ${web.searches} searches` : "";
  return { text: `${SEPARATOR}web${searches}`, color: "muted" };
}

function rightLine(state: ChatHostState, status: TurnStatus): StyledLine {
  // The model is the host's text, so it is reduced to the footer's one row before it is measured or drawn.
  const model: Span = { text: shortModel(singleRow(state.model)) };
  const context = contextSpan(state, status);
  const cost = costSpan(state);
  const web = webSpan(state);
  return [...(context === undefined ? [model] : [model, context]), cost, ...(web === undefined ? [] : [web])];
}

/**
 * The one-line footer: what the screen is doing on the left, what it costs on the right. The whole left side is the
 * warning quit hint while that hint shows, so mode and sandbox never compete with a pending quit. `glyphs` defaults to
 * the Unicode set so a caller with no theme still composes; a screen passes its resolved theme's.
 */
export function footerModel(input: {
  state: ChatHostState;
  status: TurnStatus;
  hint: FooterHint;
  copiedChars?: number;
  /** The esc layer's hint text, drawn when `hint` is `"layer"`. */
  layerHint?: string;
  glyphs?: ChatGlyphs;
  jobs?: readonly FooterJob[];
  tasks?: readonly FooterTask[];
  /**
   * The mode a switch pressed during the running turn will apply when it ends, so the mode
   * segment can name the transition before it lands. Absent — or the mode the session already
   * has — draws today's mode segment and nothing more.
   */
  queuedMode?: ChatMode;
}): {
  left: StyledLine;
  right: StyledLine;
  /** Display width of the job and task strip alone; 0 when none is drawn. */
  stripWidth: number;
} {
  const strip = formatJobStrip(input.jobs ?? [], input.tasks ?? []);
  return {
    left: leftLine({ ...input, glyphs: input.glyphs ?? GLYPHS }),
    right: [
      ...(strip === "" ? [] : [stripSpan(strip), { text: SEPARATOR, color: "muted" as const }]),
      ...rightLine(input.state, input.status),
    ],
    stripWidth: displayWidth(strip),
  };
}

/** How often the screen redraws the working line while a turn runs. */
export const WORKING_TICK_MS = 250;

/** Milliseconds one spinner frame stands for. */
const SPINNER_FRAME_MS = 120;
/** What the working line marks the turn's input and output tokens with. */
const UP_ARROW = "↑";
const DOWN_ARROW = "↓";

/**
 * The turn's elapsed milliseconds: `nowMs` past `startedAt`. A start that does not parse
 * (fixtures use `"now"`) or is missing counts as none, and a `nowMs` before the start
 * (a clock that moved back) counts as none rather than as negative time.
 */
function elapsedMs(status: TurnStatus, nowMs: number): number {
  if (status.startedAt === undefined) return 0;
  const start = Date.parse(status.startedAt);
  if (!Number.isFinite(start) || !Number.isFinite(nowMs)) return 0;
  return Math.max(0, nowMs - start);
}

/** The spinner frame showing at `elapsed`: one frame per `SPINNER_FRAME_MS`, wrapping. */
function spinnerFrame(elapsed: number, glyphs: ChatGlyphs): string {
  const frames = glyphs.spinner;
  if (frames.length === 0) return "";
  return frames[Math.floor(elapsed / SPINNER_FRAME_MS) % frames.length] ?? "";
}

/**
 * What the turn is doing, as a verb with the theme's ellipsis. A tool phase names the tool
 * by its card title, so `nax-agents__run` reads as `Agent`; a tool phase with no name can
 * only say that it is running something.
 */
function workingVerb(status: TurnStatus, glyphs: ChatGlyphs): string {
  const trailing = glyphs.ellipsis;
  switch (status.phase) {
    case "thinking":
      return `Thinking${trailing}`;
    case "writing":
      return `Writing${trailing}`;
    case "tool": {
      const title = status.toolName === undefined ? "" : toolTitle(singleRow(status.toolName));
      return title === "" ? `Running${trailing}` : `Running ${title}${trailing}`;
    }
    case "approval":
      return `Waiting for approval${trailing}`;
    case "compacting":
      return `Compacting${trailing}`;
    case "retrying":
      return `Retrying${trailing}`;
  }
}

/** The muted measurement behind the verb: the seconds, the tokens and the way out. */
function workingTokens(status: TurnStatus): string {
  const estimate = formatTokens(Math.ceil(status.streamedChars / CHARS_PER_ESTIMATED_TOKEN));
  if (status.inputTokens + status.outputTokens === 0) return `${DOWN_ARROW} ~${estimate} tokens`;
  const suffix = status.streamedChars > 0 ? ` (+~${estimate})` : "";
  return `${UP_ARROW} ${formatTokens(status.inputTokens)} ${DOWN_ARROW} ${formatTokens(status.outputTokens)}${suffix} tokens`;
}

/** The measurement behind the verb: the seconds, and — with the room for it — the tokens and the way out. */
function workingDetail(status: TurnStatus, elapsed: number, escHint?: string): string {
  const seconds = formatDuration(elapsed);
  const rest = escHint === undefined ? "" : `${SEPARATOR}${workingTokens(status)}${SEPARATOR}${escHint}`;
  return ` (${seconds}${rest})`;
}

/** What esc does on the top layer, when nothing is drawn over the turn. */
const ESC_INTERRUPT = HINT_PARTS.busy.gesture;

/**
 * The line the screen shows while a turn runs: a spinner frame and what the turn is doing, in the accent colour, then a
 * muted measurement of the time and the tokens. Undefined when no turn runs, so the screen reserves no row for it.
 * `escHint` takes the place of `esc to interrupt`, so the line names what esc would do now. A `width` fits the row to a
 * narrow screen from the same frame, verb and seconds: the tokens and the esc hint go — the footer carries the action —
 * and a row still too wide is elided at its end with the theme's ellipsis. Omitted, the row is drawn whole.
 */
export function workingLine(
  status: TurnStatus,
  nowMs: number,
  glyphs: ChatGlyphs,
  escHint: string = ESC_INTERRUPT,
  width?: number,
): StyledLine | undefined {
  if (!status.running) return undefined;
  const elapsed = elapsedMs(status, nowMs);
  const frame = spinnerFrame(elapsed, glyphs);
  // A glyph set with no frames says nothing rather than leaving a stray column.
  const head: StyledLine = frame === "" ? [] : [{ text: `${frame} `, color: "accent" }];
  const verb: StyledLine = [...head, { text: workingVerb(status, glyphs), color: "accent" }];
  const full: StyledLine = [...verb, { text: workingDetail(status, elapsed, escHint), color: "muted" }];
  if (width === undefined || spansWidth(full) <= width) return full;
  const compact: StyledLine = [...verb, { text: workingDetail(status, elapsed), color: "muted" }];
  if (spansWidth(compact) <= width) return compact;
  return elideSpansEnd(compact, width, { text: glyphs.ellipsis, color: "muted" });
}

const HEADER_TITLE = "nax chat";
/** Columns the sandbox suffix and its separator may need of the header's width. */
const HEADER_CWD_RESERVE = 20;
const HEADER_INDENT = "  ";
const HOME = "~";
const SANDBOX_ON = "sandbox on";

/** How a sandbox reads in the header: `available` is on, `unavailable` says so, else off. */
function headerSandbox(sandbox: ChatHostState["sandbox"]): string {
  if (sandbox?.kind === "available") return SANDBOX_ON;
  return sandbox?.kind === "unavailable" ? SANDBOX_UNAVAILABLE : SANDBOX_OFF;
}

/** A path with the user's home replaced by `~`; a path outside the home is left as it is. */
function withHome(path: string, home: string): string {
  const base = home.endsWith(PATH_SEPARATOR) ? home.slice(0, -PATH_SEPARATOR.length) : home;
  if (base === "") return path;
  if (path === base) return HOME;
  return path.startsWith(`${base}${PATH_SEPARATOR}`) ? `${HOME}${path.slice(base.length)}` : path;
}

/** The longest prefix of `text` that fits `columns` display columns. */
function headColumns(text: string, columns: number): string {
  let taken = "";
  let used = 0;
  for (const point of text) {
    const width = displayWidth(point);
    if (used + width > columns) break;
    taken += point;
    used += width;
  }
  return taken;
}

/** The longest suffix of `text` that fits `columns` display columns. */
function tailColumns(text: string, columns: number): string {
  let taken = "";
  let used = 0;
  for (const point of Array.from(text).reverse()) {
    const width = displayWidth(point);
    if (used + width > columns) break;
    taken = point + taken;
    used += width;
  }
  return taken;
}

/**
 * A text elided in the middle to at most `columns` display columns: the start and the end are kept and the gap between
 * them becomes the ellipsis, so a deep path still shows where it begins and what it ends in.
 * A negative or empty budget keeps the ellipsis alone.
 */
function elideMiddle(text: string, columns: number, ellipsis: string): string {
  const limit = Math.max(1, columns);
  if (displayWidth(text) <= limit) return text;
  const room = limit - displayWidth(ellipsis);
  if (room < 1) return headColumns(ellipsis, limit);
  const head = headColumns(text, Math.ceil(room / 2));
  return `${head}${ellipsis}${tailColumns(text, room - displayWidth(head))}`;
}

/** End-elision keeps the beginning of a title within its display-column budget. */
function elideEnd(text: string, columns: number, ellipsis: string): string {
  if (displayWidth(text) <= columns) return text;
  const room = columns - displayWidth(ellipsis);
  return room < 0 ? headColumns(ellipsis, columns) : `${headColumns(text, room)}${ellipsis}`;
}

const MIN_TITLE_COLUMNS = 8;

/** Elide only the name; even an exhausted budget keeps the whole ellipsis and suffix. */
function headerModel(raw: string, columns: number, ellipsis: string): string {
  const { name, suffix } = modelParts(raw);
  if (displayWidth(`${name}${suffix}`) <= columns) return `${name}${suffix}`;
  const room = Math.max(0, columns - displayWidth(suffix) - displayWidth(ellipsis));
  return `${headColumns(name, room)}${ellipsis}${suffix}`;
}

/** The session title yields first, then the model name; product, version and mode stay fixed. */
function headerTitleLine(state: ChatHostState, version: string, width: number, glyphs: ChatGlyphs): StyledLine {
  const title: Span = { text: `${glyphs.thinking} ${HEADER_TITLE}`, color: "accent", bold: true };
  const beforeModel = ` v${singleRow(version)}${SEPARATOR}`;
  const afterModel = `${SEPARATOR}${modeLabel(state.mode)}`;
  const modelRoom = width - displayWidth(`${title.text}${beforeModel}${afterModel}`);
  const model = headerModel(singleRow(state.model), modelRoom, glyphs.ellipsis);
  const facts = `${beforeModel}${model}${afterModel}`;
  const room = width - displayWidth(`${title.text}${facts}${SEPARATOR}`);
  const sessionTitle =
    state.meta.title !== null && room >= MIN_TITLE_COLUMNS
      ? `${SEPARATOR}${elideEnd(singleRow(sessionTitleText(state.meta.title, state.sessionId)), room, glyphs.ellipsis)}`
      : "";
  return [title, { text: `${facts}${sessionTitle}`, color: "muted" }];
}

/** The header's second line: where the session runs, and what it runs in. */
function headerPathLine(
  state: ChatHostState,
  cwd: string,
  home: string,
  width: number,
  glyphs: ChatGlyphs,
): StyledLine {
  const budget = Math.max(1, width - HEADER_CWD_RESERVE);
  const path = withHome(singleRow(cwd), singleRow(home));
  const shown = elideMiddle(path, budget, glyphs.ellipsis);
  return [
    { text: `${HEADER_INDENT}${shown}` },
    { text: `${SEPARATOR}${headerSandbox(state.sandbox)}`, color: "muted" },
  ];
}

/** The header's third line: a rule the full width of the terminal, closing the header off. */
function headerRuleLine(width: number, glyphs: ChatGlyphs): StyledLine {
  return [{ text: glyphs.rule.repeat(width), color: "border" }];
}

/**
 * The screen's fixed header: the product and the session's model and mode, where it runs, and a rule the width of the
 * terminal. `width` below `MIN_LAYOUT_WIDTH` is treated as that minimum, and the path is elided in the middle to leave
 * the sandbox suffix room. `glyphs` defaults to the Unicode set, so a caller without a theme still composes a header.
 */
export function headerLines(input: {
  state: ChatHostState;
  version: string;
  cwd: string;
  home: string;
  width: number;
  glyphs?: ChatGlyphs;
}): readonly StyledLine[] {
  const width = resolveWidth(input.width);
  const glyphs = input.glyphs ?? GLYPHS;
  return [
    headerTitleLine(input.state, input.version, width, glyphs),
    headerPathLine(input.state, input.cwd, input.home, width, glyphs),
    headerRuleLine(width, glyphs),
  ];
}
