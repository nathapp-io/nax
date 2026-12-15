/**
 * `/copy [N]`: what an agent response is, which one a number names, and the code blocks a
 * response offers as separate choices.
 *
 * A response is one turn's reply text: the pieces a turn writes between its tool calls are one
 * response, joined by a blank line, because that is what the person read as the answer. Every
 * reply entry is the top-level agent's — a subagent forwards only tool activity — so grouping
 * by `turnId` cannot pull a nested agent's words in. A resumed session's replies carry one id
 * per stored message instead, so those are grouped by the user message before them. What is copied is the raw markdown the
 * model wrote, not the rendered rows.
 */
import { HISTORY_TURN_PREFIX } from "./history-replay";
import { singleRow } from "./layout-lines";
import type { PickerEntry, PickerModel } from "./picker-model";
import type { TranscriptEntry } from "./transcript-model";

/** The picker's title, in the words the slash menu uses. */
export const COPY_TITLE = "Copy response";
const FULL_RESPONSE = "Full response";
/** The label a fence with no info string gets. */
const UNNAMED_BLOCK = "code";
const RESPONSE_SEPARATOR = "\n\n";

/** One fenced block: its info-string language (empty when none) and its body without the fences. */
export interface CodeBlock {
  readonly lang: string;
  readonly code: string;
}

/** One row the copy picker offers, and the text choosing it copies. */
export interface CopyChoice {
  readonly label: string;
  readonly detail: string;
  readonly text: string;
}

/** The entries that start a turn: what a resumed session's replies are grouped by. */
const TURN_OPENERS: ReadonlySet<TranscriptEntry["kind"]> = new Set(["user", "skill", "background"]);

/** Every response in the transcript, oldest first; a turn whose text is only whitespace is none. */
export function responses(entries: readonly TranscriptEntry[]): readonly string[] {
  const byTurn = new Map<string, readonly string[]>();
  let opened = 0;
  for (const entry of entries) {
    if (TURN_OPENERS.has(entry.kind)) opened += 1;
    if (entry.kind !== "reply") continue;
    const key = entry.turnId.startsWith(HISTORY_TURN_PREFIX) ? `${HISTORY_TURN_PREFIX}turn-${opened}` : entry.turnId;
    byTurn.set(key, [...(byTurn.get(key) ?? []), entry.text]);
  }
  return [...byTurn.values()]
    .map((pieces) =>
      pieces
        .map((piece) => piece.trim())
        .filter((piece) => piece !== "")
        .join(RESPONSE_SEPARATOR),
    )
    .filter((text) => text !== "");
}

/** The response `back` names (1 = latest), or the notice explaining why there is none. */
export function copyTarget(
  entries: readonly TranscriptEntry[],
  back: number,
): { readonly text: string } | { readonly notice: string } {
  const all = responses(entries);
  if (all.length === 0) return { notice: "no response to copy yet" };
  const text = all[all.length - back];
  if (text === undefined)
    return { notice: `only ${all.length} ${all.length === 1 ? "response" : "responses"} to copy` };
  return { text };
}

/** An opening fence: its indent, its run of three or more backticks or tildes, and the info string. */
const FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

/** Whether `line` closes a fence opened with `fence`: the same character, at least as many. */
function closes(line: string, fence: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= fence.length && trimmed === (fence[0] ?? "").repeat(trimmed.length);
}

/** Strip the opening fence's own indent from a body line, as far as the line repeats it. */
function dedent(line: string, indent: string): string {
  let cut = 0;
  while (cut < indent.length && line[cut] === indent[cut]) cut += 1;
  return line.slice(cut);
}

/**
 * The fence a line opens and its language, or undefined. A backtick fence whose info string
 * holds a backtick is not a fence (CommonMark): "```npm i``` installs it" is inline code.
 */
function openFence(line: string): { indent: string; fence: string; lang: string } | undefined {
  const match = FENCE.exec(line);
  if (match === null) return undefined;
  const [, indent = "", fence = "", info = ""] = match;
  if (fence.startsWith("`") && info.includes("`")) return undefined;
  return { indent, fence, lang: info.trim().split(/\s+/)[0] ?? "" };
}

/** The fenced code blocks in a markdown text, in order; an unclosed fence runs to the end. */
export function codeBlocks(text: string): readonly CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const lines = text.split("\n");
  let index = 0;
  while (index < lines.length) {
    const open = openFence(lines[index] ?? "");
    index += 1;
    if (open === undefined) continue;
    const body: string[] = [];
    while (index < lines.length && !closes(lines[index] ?? "", open.fence)) {
      body.push(dedent(lines[index] ?? "", open.indent));
      index += 1;
    }
    index += 1;
    blocks.push({ lang: open.lang, code: body.join("\n") });
  }
  return blocks;
}

function lineCount(text: string): string {
  const count = text.split("\n").length;
  return `${count} ${count === 1 ? "line" : "lines"}`;
}

/** The whole response first, then one choice per code block, named by language and first line. */
export function copyChoices(text: string): readonly CopyChoice[] {
  const blocks = codeBlocks(text).map((block) => {
    const first = block.code.split("\n").find((line) => line.trim() !== "") ?? "";
    const label = singleRow(`${block.lang || UNNAMED_BLOCK}  ${first.trim()}`).trimEnd();
    return { label, detail: lineCount(block.code), text: block.code };
  });
  return [{ label: FULL_RESPONSE, detail: lineCount(text), text }, ...blocks];
}

/** The copy picker: one row per choice, its value the choice's index. */
export function copyPickerModel(choices: readonly CopyChoice[]): PickerModel {
  const entries: readonly PickerEntry[] = choices.map((choice, index) => ({
    value: String(index),
    label: choice.label,
    detail: choice.detail,
  }));
  return { kind: "copy", title: COPY_TITLE, entries };
}
