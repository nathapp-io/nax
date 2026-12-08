/**
 * A tolerant, line-by-line reader for the compaction select reply.
 *
 * One wrong entry must not sink the whole reply: each action line is read on its own, a faulty
 * one is recorded as skipped with its reason, and every other line is still used. Prose, blank
 * lines and code-fence lines are ignored and never reported.
 */
import type { MemoryNote } from "@nathapp/nax-agent";
import { MEMORY_SLUG_RE } from "@nathapp/nax-agent";
import { validateMemoryCompactionPlan } from "@nathapp/nax-agent/internal";
import type { MemoryCompactSelection } from "./memory-compact";

/** A skipped line's `text` is cut to this many characters. */
export const MEMORY_COMPACT_SKIPPED_TEXT_MAX = 160;

/** An unreadable select reply is kept up to this many characters. */
export const MEMORY_COMPACT_REPLY_KEEP_MAX = 4000;

/** One action line of a select reply that was not used, and why. */
export interface MemoryCompactSkippedLine {
  readonly line: number;
  readonly text: string;
  readonly reason: string;
}

type Retire = MemoryCompactSelection["retire"][number];
type Merge = MemoryCompactSelection["merge"][number];

const LIST_MARKER_RE = /^(?:[-*+]|\d+[.)])\s*/;
const NONE_RE = /^NONE\.?$/i;
const KEYWORD_RE = /^([A-Za-z]+)(?![A-Za-z0-9_])/;
const KEYWORD_PUNCTUATION_RE = /^[*`:]+/;
const SLUG_QUOTES_RE = /^[`"']+|[`"']+$/g;
const LEADING_EMPHASIS_RE = /^[`*]+/;
const DIFFERENT_TYPES = "the sources are of different types";
/** A retire takes no slug, so the target-collision rule has nothing to check against. */
const NO_SLUGS: ReadonlySet<string> = new Set();

interface ActionLine {
  readonly keyword: "RETIRE" | "MERGE";
  readonly rest: string;
}

interface ReadState {
  readonly candidates: readonly MemoryNote[];
  readonly types: ReadonlyMap<string, MemoryNote["type"]>;
  readonly named: Set<string>;
  readonly targets: Set<string>;
}

/** Strip indentation, one list marker and leading emphasis characters. */
function normalise(raw: string): string {
  return raw.trimStart().replace(LIST_MARKER_RE, "").replace(LEADING_EMPHASIS_RE, "").trimEnd();
}

/** The action a normalised line holds, or `null` when it is prose. */
function readAction(line: string): ActionLine | null {
  const word = KEYWORD_RE.exec(line)?.[1];
  if (word === undefined) return null;
  const upper = word.toUpperCase();
  if (upper !== "RETIRE" && upper !== "MERGE") return null;
  if (word !== upper && !line.includes("|")) return null;
  return { keyword: upper, rest: line.slice(word.length).replace(KEYWORD_PUNCTUATION_RE, "") };
}

function cleanSlug(text: string): string {
  return text.trim().replace(SLUG_QUOTES_RE, "").trim();
}

/** The first fault among the named slugs, or `null`. */
function sourceFault(sources: readonly string[], state: ReadState): string | null {
  for (const slug of sources) if (!state.types.has(slug)) return `"${slug}" is not a candidate note`;
  const seen = new Set<string>();
  for (const slug of sources) {
    if (seen.has(slug)) return `"${slug}" is named twice in this line`;
    seen.add(slug);
  }
  for (const slug of sources) if (state.named.has(slug)) return `"${slug}" is already named by an earlier line`;
  return null;
}

function readRetire(rest: string, state: ReadState): Retire | string {
  const pipe = rest.indexOf("|");
  const reason = pipe < 0 ? "" : rest.slice(pipe + 1).trim();
  if (reason === "") return 'no reason after "|"';
  const slug = cleanSlug(rest.slice(0, pipe));
  const fault = sourceFault([slug], state);
  if (fault !== null) return fault;
  // The plan validator's own retire rules, applied to this line alone, so a reason it would
  // refuse skips this line rather than refusing the whole plan (#3155).
  const check = validateMemoryCompactionPlan({ retire: [{ slug, reason }], merge: [] }, state.candidates, NO_SLUGS);
  if (!check.ok) return check.reasons.join("; ");
  state.named.add(slug);
  return { slug, reason };
}

function readMerge(rest: string, state: ReadState): Merge | string {
  const pipe = rest.indexOf("|");
  const description = pipe < 0 ? "" : rest.slice(pipe + 1).trim();
  if (description === "") return 'no description after "|"';
  const head = rest.slice(0, pipe);
  const arrow = head.indexOf("->");
  const target = arrow < 0 ? "" : cleanSlug(head.slice(arrow + 2));
  if (target === "") return 'no "->" target';
  const sources = head.slice(0, arrow).split(",").map(cleanSlug);
  if (sources.length < 2) return "a merge needs at least 2 sources";
  const fault = sourceFault(sources, state);
  if (fault !== null) return fault;
  const type = state.types.get(sources[0] ?? "");
  if (sources.some((s) => state.types.get(s) !== type)) return DIFFERENT_TYPES;
  if (type !== "project" && type !== "reference") return DIFFERENT_TYPES;
  if (!MEMORY_SLUG_RE.test(target)) return `"${target}" is not a valid slug`;
  if (state.targets.has(target)) return `"${target}" is already the target of an earlier line`;
  state.targets.add(target);
  for (const slug of sources) state.named.add(slug);
  return { from: sources, into: { slug: target, type, description } };
}

/** Read a select reply line by line; `null` when it holds no action line and no NONE line. */
export function readMemoryCompactSelectionLines(
  output: string,
  candidates: readonly MemoryNote[],
): MemoryCompactSelection | null {
  const state: ReadState = {
    candidates,
    types: new Map(candidates.map((n) => [n.slug, n.type])),
    named: new Set(),
    targets: new Set(),
  };
  const retire: Retire[] = [];
  const merge: Merge[] = [];
  const skipped: MemoryCompactSkippedLine[] = [];
  let seen = false;
  output.split("\n").forEach((rawLine, index) => {
    const original = rawLine.replace(/\r$/, "");
    const line = normalise(original);
    if (NONE_RE.test(line)) {
      seen = true;
      return;
    }
    const action = readAction(line);
    if (action === null) return;
    seen = true;
    const result = action.keyword === "RETIRE" ? readRetire(action.rest, state) : readMerge(action.rest, state);
    if (typeof result === "string") {
      skipped.push({ line: index + 1, text: original.slice(0, MEMORY_COMPACT_SKIPPED_TEXT_MAX), reason: result });
    } else if ("reason" in result) {
      retire.push(result);
    } else {
      merge.push(result);
    }
  });
  return seen ? { retire, merge, skipped } : null;
}
