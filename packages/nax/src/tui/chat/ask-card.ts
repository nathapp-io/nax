/**
 * Ask cards — the pure model behind the framed card an approval (or a question) puts in
 * place of the chat input.
 *
 * The model carries no colour and no glyph: it names the border's intent, the title, the
 * options in the order they are offered and the lines of an Edit's diff, and `AskCard.tsx`
 * draws them. Title and attribution come from what the session reported, the options from
 * the controller's remembering policy (passed in, never re-derived here), and the diff from
 * the transcript entry the ask's `callId` names — the same `diffLines` the tool card uses,
 * so one replacement text reads identically in both places.
 *
 * Every string that reaches the card came from a tool, an MCP server or the host, so each is
 * sanitised before it becomes span text: a reason carrying `\u001b[?1049l` cannot leave the
 * alternate screen.
 */

import type { ChoiceQuestion } from "@nathapp/nax-agent";
import type { AskChoice, ChatApproval, ChatPendingAsk } from "@/chat";
import { sanitizeText } from "./styled-line";
import { type DiffLine, diffLines } from "./tool-card";
import type { TranscriptEntry } from "./transcript-model";

/** What the frame's border says about the ask: a caution, or a refusal waiting to happen. */
export type AskBorder = "warning" | "danger";

/** One option the card offers, numbered as the card numbers it. */
export interface AskOption {
  /** 1-based position in the list, as the card draws it. */
  readonly index: number;
  /** The option's own words, without the number the card prefixes. */
  readonly label: string;
  /** What choosing it resolves. */
  readonly choice: AskChoice;
}

/** The first option's words: yes, this once. */
export const ASK_YES = "Yes";
/** The second option's words: yes, and every later ask carrying the same key. */
export const ASK_YES_SESSION = "Yes, and don't ask again for this in this session";
/** The last option's words: no, with the input freed to say what to do instead. */
export const ASK_NO = "No, tell nax what to do instead (esc)";
/** What a question card titles itself: nax is the one asking. */
export const ASK_QUESTION_TITLE = "nax asks";
/** What the card calls an ask that wants to run outside the OS sandbox. */
const UNSANDBOXED_NOTE = "outside the sandbox";
/** The card's own words for what each tool's approval is about. */
const TITLES: ReadonlyMap<string, string> = new Map([
  ["Bash", "Bash command"],
  ["Edit", "Edit file"],
  ["Write", "Write file"],
  ["Delete", "Delete file"],
]);
/** The provider-qualified prefix of the `nax-agents` provider's tools: an agent run. */
const AGENT_TOOL_PREFIX = "nax-agents__";
/** The prefix of `nax-jobs`' tools: nax's own job launcher, not an MCP server. */
const JOB_TOOL_PREFIX = "nax-jobs__";
/** What a job tool's card is called, per kind. */
const JOB_CARD_TITLES: ReadonlyMap<string, string> = new Map([
  ["plan", "nax plan"],
  ["run", "nax run"],
  ["bot_review", "nax bot review"],
  ["bot_fix", "nax bot fix"],
  ["publish", "nax publish"],
  ["cancel", "Cancel nax job"],
  ["chain", "nax chain"],
]);
/** What an unknown job kind's title starts with, before the kind's own words. */
const JOB_TITLE = "nax";
/** What a `_` reads as inside an unknown job kind's title. */
const KIND_WORD_SEPARATOR = "_";
/**
 * The job kinds whose card draws one launch: a command that states exactly what will run, so
 * the summary the host built (`nax bot fix #3078`) is a near-duplicate of it. A `chain` keeps
 * its summary — `full run of N steps: …` says what the argv list does not — and a `cancel`
 * carries no command at all.
 */
const SINGLE_LAUNCH_KINDS: ReadonlySet<string> = new Set(["plan", "run", "bot_review", "bot_fix", "publish"]);
/** The host's own choices, named the way the user reads them rather than by their tool id. */
const HOST_CHOICE_TITLES: ReadonlyMap<string, string> = new Map([
  ["nax-close", "Quit nax chat"],
  ["nax-memory-compact", "Compact memory"],
  ["nax-run__ask", "nax run asks"],
]);
/** What separates an MCP server's name from its tool's name. */
const PROVIDER_SEPARATOR = "__";
const AGENT_TITLE = "Agent";
const MCP_TITLE = "MCP tool";
/** The one tool whose approval carries a diff: the replacement it wants to make. */
const DIFF_TOOL = "Edit";
/** The host's tag for an ask a subagent raised: `[agent <name>] ` before its own reason. */
const AGENT_REASON = /^\[agent ([^\]\n]+)\] /;
const TITLE_SEPARATOR = " · ";
/** The tool whose summary the host builds as `Bash command=<command>`, the line the card already draws bold. */
const COMMAND_TOOL = "Bash";

export interface AskCardOptions {
  /** Whether the ask may be remembered for the session — `controller.canRemember(ask)`, not re-derived here. */
  readonly canRemember: boolean;
  /** The transcript, where an Edit approval's diff is looked up by `callId`. */
  readonly entries: readonly TranscriptEntry[];
}

export interface AskCardApproval {
  readonly kind: "approval";
  readonly title: string;
  readonly tag?: string;
  readonly command?: string;
  readonly summary: string;
  readonly reason: string;
  readonly border: AskBorder;
  readonly options: readonly AskOption[];
  readonly diff: readonly DiffLine[];
}

export interface AskCardQuestion {
  readonly kind: "question";
  readonly title: string;
  readonly text: string;
  readonly border: AskBorder;
}

export interface AskCardChoice {
  readonly kind: "choice";
  readonly title: string;
  readonly summary: string;
  readonly reason: string;
  readonly fallback: string;
  readonly options: readonly { readonly index: number; readonly label: string; readonly id: string }[];
}

/**
 * A question ask that carries a question set (US-005): the structured card `ChoiceQuestionCard`
 * draws, rather than the free-text box an ordinary question gets. Every string is the ask's own,
 * sanitised here, so the drawing code never has to remember to.
 */
export interface AskCardChoiceQuestion {
  readonly kind: "choice-question";
  readonly title: string;
  /** The context line above the questions; empty when the asker wrote none. */
  readonly prompt: string;
  readonly border: AskBorder;
  readonly questions: readonly ChoiceQuestion[];
}

export type AskCardModel = AskCardApproval | AskCardQuestion | AskCardChoice | AskCardChoiceQuestion;

/** The card's title: what the tool does, plus the sandbox note when it wants out. */
function askTitle(ask: ChatApproval, tool: string): string {
  const named = TITLES.get(tool);
  const base = named ?? jobTitle(tool) ?? (tool.startsWith(AGENT_TOOL_PREFIX) ? AGENT_TITLE : mcpTitle(tool));
  return ask.unsandboxed === true ? `${base}${TITLE_SEPARATOR}${UNSANDBOXED_NOTE}` : base;
}

/** The kind a `nax-jobs` tool names, or undefined when the tool belongs to another provider. */
function jobKind(tool: string): string | undefined {
  return tool.startsWith(JOB_TOOL_PREFIX) ? tool.slice(JOB_TOOL_PREFIX.length) : undefined;
}

/**
 * A `nax-jobs` approval's title: nax's own job launcher, named the way the person asked for it.
 * A kind the card has no words for yet reads as its own name (`new_kind` -> `nax new kind`).
 */
function jobTitle(tool: string): string | undefined {
  const kind = jobKind(tool);
  if (kind === undefined) return undefined;
  return JOB_CARD_TITLES.get(kind) ?? `${JOB_TITLE} ${kind.split(KIND_WORD_SEPARATOR).join(" ")}`.trim();
}

/** A provider-qualified name reads as the MCP tool it is; any other keeps its own name. */
function mcpTitle(tool: string): string {
  return tool.includes(PROVIDER_SEPARATOR) ? `${MCP_TITLE} ${tool}` : tool;
}

function stringField(source: unknown, field: string): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const value = Reflect.get(source, field);
  return typeof value === "string" ? value : undefined;
}

/** The input an ask's call carried, wherever the transcript recorded it. */
interface RecordedCall {
  readonly input: unknown;
}

/**
 * The call the ask names: a top-level entry, or a subagent call the reducer nested under the
 * agent card that ran it. A subagent's approval names its own child call, so searching only
 * the top-level entries would leave every attributed Edit approval without its diff.
 */
function recordedCall(entries: readonly TranscriptEntry[], callId: string | undefined): RecordedCall | undefined {
  if (callId === undefined) return undefined;
  for (const entry of entries) {
    if (entry.kind !== "tool") continue;
    if (entry.callId === callId) return { input: entry.input };
    const child = entry.children.find((item) => item.callId === callId);
    if (child !== undefined) return { input: child.input };
  }
  return undefined;
}

/**
 * The diff of an Edit approval: the replacement the recorded call carried, read the way the
 * tool card reads it. Only an Edit has one — a Write approval would show what it is about to
 * write, not the file it replaces — and an ask with no recorded call, or a call missing
 * either side of the replacement, has none either. The call may be one a subagent made, so
 * it is looked up among the nested calls as well as the top-level ones.
 */
function askDiff(tool: string, ask: ChatApproval, entries: readonly TranscriptEntry[]): readonly DiffLine[] {
  if (tool !== DIFF_TOOL) return [];
  const entry = recordedCall(entries, ask.callId);
  if (entry === undefined) return [];
  const oldText = stringField(entry.input, "old_string");
  const newText = stringField(entry.input, "new_string");
  if (oldText === undefined || newText === undefined) return [];
  return diffLines(oldText, newText).map((line) => ({ sign: line.sign, text: sanitizeText(line.text) }));
}

/** The reason with a subagent's tag taken off it, and the tag itself when there was one. */
interface Attribution {
  readonly reason: string;
  readonly tag?: string;
}

function attribution(reason: string): Attribution {
  const match = AGENT_REASON.exec(reason);
  if (match === null) return { reason };
  return { reason: reason.slice(match[0].length), tag: `[agent ${match[1]}]` };
}

/**
 * The summary the card draws under the command: nothing when it only restates it. A nax job's
 * single-launch card draws the exact argv, which states what will run, so its summary adds
 * nothing beside it. The host builds a Bash summary as `Bash command=<command>`, cut to a length
 * limit, so a summary that is that text (or a cut prefix of it) adds nothing to the bold command
 * line either. Any other summary (more fields, another tool, no command, the withheld-secret
 * form) stays. A blank command keeps it too: the card draws no command line then, and the
 * summary is all that names the call.
 */
function askSummaryText(tool: string, command: string | undefined, summary: string): string {
  if (command === undefined || command.trim() === "") return summary;
  const kind = jobKind(tool);
  if (kind !== undefined && SINGLE_LAUNCH_KINDS.has(kind)) return "";
  if (tool !== COMMAND_TOOL) return summary;
  return `${tool} command=${command}`.startsWith(summary) && summary.startsWith(`${tool} command=`) ? "" : summary;
}

/** The options in the order they are offered; the session option only while it is allowed. */
function askOptions(canRemember: boolean): readonly AskOption[] {
  const yes: AskOption = { index: 1, label: ASK_YES, choice: "allow_once" };
  if (!canRemember) return [yes, { index: 2, label: ASK_NO, choice: "deny" }];
  return [
    yes,
    { index: 2, label: ASK_YES_SESSION, choice: "allow_session" },
    { index: 3, label: ASK_NO, choice: "deny" },
  ];
}

/** One question set, every string sanitised: the only place a choice ask's text is cleaned. */
function choiceQuestions(questions: readonly ChoiceQuestion[]): readonly ChoiceQuestion[] {
  return questions.map((question) => ({
    header: sanitizeText(question.header),
    question: sanitizeText(question.question),
    multiSelect: question.multiSelect,
    allowOther: question.allowOther,
    required: question.required,
    options: question.options.map((option) =>
      option.description === undefined
        ? { label: sanitizeText(option.label) }
        : { label: sanitizeText(option.label), description: sanitizeText(option.description) },
    ),
  }));
}

/** The card for one ask: an approval's identity, options and diff, or a question's text. */
export function askCardModel(ask: ChatPendingAsk, options: AskCardOptions): AskCardModel {
  if (ask.type === "question") {
    const questions = ask.questions;
    if (questions !== undefined && questions.length > 0) {
      return {
        kind: "choice-question",
        title: ASK_QUESTION_TITLE,
        prompt: sanitizeText(ask.prompt ?? ""),
        border: "warning",
        questions: choiceQuestions(questions),
      };
    }
    return { kind: "question", title: ASK_QUESTION_TITLE, text: sanitizeText(ask.text), border: "warning" };
  }
  if (ask.type === "host_choice") {
    const tool = sanitizeText(ask.tool);
    return {
      kind: "choice",
      title: HOST_CHOICE_TITLES.get(tool) ?? tool,
      summary: sanitizeText(ask.summary),
      reason: sanitizeText(ask.reason),
      fallback: ask.fallback,
      options: ask.choices.map((choice, index) => ({
        index: index + 1,
        label: sanitizeText(choice.label),
        id: choice.id,
      })),
    };
  }
  const tool = sanitizeText(ask.tool);
  const said = attribution(sanitizeText(ask.reason));
  const command = ask.command === undefined ? undefined : sanitizeText(ask.command);
  return {
    kind: "approval",
    title: askTitle(ask, tool),
    ...(said.tag === undefined ? {} : { tag: said.tag }),
    ...(command === undefined ? {} : { command }),
    summary: askSummaryText(tool, command, sanitizeText(ask.summary)),
    reason: said.reason,
    border: ask.unsandboxed === true ? "danger" : "warning",
    options: askOptions(options.canRemember),
    diff: askDiff(tool, ask, options.entries),
  };
}
