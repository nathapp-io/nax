/**
 * US-003 (SPEC-lazy-rules-delivery) — the rules index prompt text.
 *
 * Workflow mode no longer pushes every rule body into the brief. Instead the
 * brief carries this index: one line per rule, built from rule frontmatter, so
 * the agent knows which rules exist and opens the file it needs. The bodies are
 * delivered on demand by the native rule-delivery handlers (US-005), which is
 * why `shownAutomatically` changes one sentence: a native session is told the
 * text will arrive by itself, an ACP session ("claude", "codex", …) is told to
 * read the rule's file before writing.
 *
 * Prompt text lives here, not in `src/workflow/`, per the Prompt Builder
 * Convention (forbidden-patterns-source.md).
 */
import { canonicalRulePriority, type ResolvedRule, type RuleSource } from "@/context/rules/rule-set";

/** One line of the index. */
export interface RulesIndexEntry {
  readonly ruleId: string;
  readonly displayPath: string;
  readonly source: RuleSource;
  /** `description:` frontmatter, else the first Markdown heading, else the rule id. */
  readonly description: string;
  /** Empty means every file. */
  readonly appliesTo: readonly string[];
  readonly priority: number;
}

const INDEX_HEADING = "## Rules index";
const INDEX_INTRO_AUTOMATIC =
  "Each rule's full text is shown to you the first time you read, write or edit a file it applies to.";
const INDEX_INTRO_MANUAL = "Before you write or edit a file a rule applies to, read that rule's file.";
const ALL_FILES_SCOPE = "all files";

/** Delivery text (US-005): the nudge prefix on Read, the block content on Write/Edit. */
const DELIVERY_INTRO = "Rules that apply to";
/** The listing a rule past the byte cap gets — its id and file, never its body. */
const DELIVERY_LISTED_ONLY = "Also applies (not shown, open the file):";
/** The refuse-once sentence a Write/Edit block ends with, so the retry is safe. */
const DELIVERY_RETRY = "No files were changed. Review these rules and retry the tool call.";
/** The only line break the delivery text is written with, so the only one it is read back on. */
const DELIVERY_LINE_BREAK = "\n";
/** What the delivery line says before the path it names. */
const DELIVERY_PREFIX = `${DELIVERY_INTRO} `;

/**
 * An ATX heading (`# Title`, `## Title ##`). Setext headings are not
 * recognised: the canonical rules store uses ATX, and a rule with no ATX
 * heading falls back to its rule id, which is honest rather than guessy.
 */
const ATX_HEADING_RE = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m;

function firstHeadingText(content: string): string | undefined {
  const heading = content.match(ATX_HEADING_RE)?.[1]?.trim();
  return heading ? heading : undefined;
}

/** The index line for one rule. */
function toLine(entry: RulesIndexEntry): string {
  const override = entry.source === "override" ? ", override" : "";
  const scope = entry.appliesTo.length > 0 ? entry.appliesTo.join(", ") : ALL_FILES_SCOPE;
  return `- \`${entry.ruleId}\` (${entry.displayPath}${override}): ${entry.description}. Applies to: ${scope}`;
}

/** Priority ascending, then rule id — code-point, never localeCompare (CTX-5). */
function byPriorityThenId(a: RulesIndexEntry, b: RulesIndexEntry): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
}

/** A resolved rule as one index entry. */
export function toRulesIndexEntry(rule: ResolvedRule): RulesIndexEntry {
  return {
    ruleId: rule.ruleId,
    displayPath: rule.displayPath,
    source: rule.source,
    description: rule.description?.trim() || firstHeadingText(rule.content) || rule.ruleId,
    appliesTo: rule.appliesTo ?? [],
    priority: canonicalRulePriority(rule),
  };
}

/**
 * The "## Rules index" section, or "" when no rule applies.
 *
 * The input order is not significant: the section sorts its own copy, so two
 * runs over the same rule set produce the same brief byte for byte.
 */
export function buildRulesIndexSection(input: {
  readonly entries: readonly RulesIndexEntry[];
  readonly shownAutomatically: boolean;
}): string {
  if (input.entries.length === 0) return "";
  const intro = input.shownAutomatically ? INDEX_INTRO_AUTOMATIC : INDEX_INTRO_MANUAL;
  const lines = [...input.entries].sort(byPriorityThenId).map(toLine);
  return `${INDEX_HEADING}\n\nThis repository's rules. ${intro} Open a rule's file to read it sooner.\n\n${lines.join("\n")}\n`;
}

/** US-006 — the changed-file section's fixed heading and its one instruction. */
const CHANGED_FILES_HEADING = "## Rules for the changed files";
const CHANGED_FILES_INTRO = "Read a rule's file before you judge the changed code against it.";
/** At most this many example paths per line; the count carries the rest. */
const MAX_EXAMPLE_PATHS = 3;

/** One rule and the changed files it governs (US-006); `paths` are in diff order. */
export interface ChangedFileRuleGroup {
  readonly rule: RulesIndexEntry;
  readonly paths: readonly string[];
}

/**
 * One line of the changed-file section: the rule, its file, how many changed
 * files it governs and up to `MAX_EXAMPLE_PATHS` of them.
 *
 * The counter reads `changed files` at every count, including 1: the File Format
 * in SPEC-lazy-rules-delivery § Changed-file rules section is verbatim, and this
 * label is part of it. An empty group still renders its count, so the line never
 * ends in a dangling example list.
 */
function toChangedFileLine(group: ChangedFileRuleGroup): string {
  const examples = group.paths.slice(0, MAX_EXAMPLE_PATHS);
  const exampleText = examples.length > 0 ? `, e.g. ${examples.join(", ")}` : "";
  return `- \`${group.rule.ruleId}\` (${group.rule.displayPath}): ${group.paths.length} changed files${exampleText}`;
}

/**
 * The "## Rules for the changed files" section a review package carries (US-006).
 *
 * A large branch matches most of a repository's rules, and a reviewer that has to
 * be told about all of them reads none of them. This section names the rule files
 * that govern the surviving changed files and never a body: the reviewer opens the
 * file it needs. Ids, display paths, counts and example paths only, and the section
 * is omitted entirely (`""`) when no rule governs a changed file.
 *
 * The caller's group order is preserved — groups arrive in diff order of the file
 * that first matched each rule — and the caller's arrays are not sorted in place.
 */
export function buildChangedFileRulesSection(groups: readonly ChangedFileRuleGroup[]): string {
  if (groups.length === 0) return "";
  const lines = groups.map(toChangedFileLine);
  return `${CHANGED_FILES_HEADING}\n\n${CHANGED_FILES_INTRO}\n\n${lines.join("\n")}\n`;
}

/**
 * The delivered-rule text (US-005): what a native session is handed when it
 * reads a governed file, or when it tries to write one whose rule it has not
 * seen yet.
 *
 * The bodies arrive verbatim, each under its own `### <ruleId> (<displayPath>)`
 * heading, because a body that has been summarised is a rewrite of the rule.
 * Rules the caller's byte cap kept out are listed by id and file only — enough
 * for the model to open the file, and the listing is what makes a later call
 * deliver them.
 *
 * `mode` decides one sentence and nothing else: a Read is nudged (the file
 * still arrives), a Write/Edit is refused once with the retry sentence the
 * directory-scoped instruction flow already uses.
 */
export function buildRuleDeliveryText(input: {
  readonly path: string;
  readonly delivered: readonly ResolvedRule[];
  readonly listedOnly: readonly ResolvedRule[];
  readonly mode: "read" | "write";
}): string {
  const blocks: string[] = [`${DELIVERY_INTRO} ${input.path}:\n`];
  for (const rule of input.delivered) {
    blocks.push(`### ${rule.ruleId} (${rule.displayPath})\n${rule.content.trimEnd()}\n`);
  }
  for (const rule of input.listedOnly) {
    blocks.push(`${DELIVERY_LISTED_ONLY} ${rule.ruleId} (${rule.displayPath})`);
  }
  if (input.mode === "write") blocks.push(DELIVERY_RETRY);
  return `${blocks.join("\n")}\n`;
}

/**
 * What a held Write or Edit's result says (chat-transcript-honesty US-002): the
 * path the delivery was for, and the rule ids the text still names in order of
 * appearance.
 */
export interface RuleHold {
  readonly path: string;
  readonly ruleIds: readonly string[];
}

/** Whether a line carries anything: a blank one is a paragraph break, not a rule. */
function isNotBlank(line: string): boolean {
  return line.trim() !== "";
}

/** The path a delivery line names, or undefined when the line is not the delivery line. */
function deliveryPath(line: string): string | undefined {
  if (!line.startsWith(DELIVERY_PREFIX) || !line.endsWith(":")) return undefined;
  const path = line.slice(DELIVERY_PREFIX.length, -1);
  return path === "" ? undefined : path;
}

/** The `### <ruleId> (<displayPath>)` heading a delivered rule's body follows. */
const DELIVERY_HEADING = "### ";

/**
 * A delivery line's id and display path, in the one shape the builder writes them: neither
 * part carries a space or a parenthesis, so a rule body's own Markdown heading (`### API
 * Client`) is not read as a rule id.
 */
const NAMED_RULE = /^([^\s()]+) \(([^\s()]+)\)$/;

/** The id a line names, when the line is `prefix` followed by `<ruleId> (<displayPath>)`. */
function ruleIdOn(line: string, prefix: string): string | undefined {
  if (!line.startsWith(prefix)) return undefined;
  return NAMED_RULE.exec(line.slice(prefix.length))?.[1];
}

/** The rule id a delivery line names: a delivered rule's heading, or a listed-only line. */
function ruleIdOnDeliveryLine(line: string): string | undefined {
  return ruleIdOn(line, DELIVERY_HEADING) ?? ruleIdOn(line, `${DELIVERY_LISTED_ONLY} `);
}

/** The rule ids the delivery lines after the first one name, in order of appearance. */
function ruleIdsAfter(lines: readonly string[]): readonly string[] {
  const ids: string[] = [];
  for (const line of lines) {
    const ruleId = ruleIdOnDeliveryLine(line);
    if (ruleId !== undefined) ids.push(ruleId);
  }
  return ids;
}

/**
 * The rule hold a Write or Edit's result text describes, or undefined for any
 * other text — the reader `tool-card-error.ts` uses to draw a held card as one
 * row.
 *
 * Read from the text rather than from the rules that produced it, so a result
 * the preview byte cap cut short still reads: the headings the cut left are the
 * ids the card can name. The format's one owner is this module, which writes it
 * (`buildRuleDeliveryText`) and reads it back, so the two cannot drift.
 */
export function summarizeRuleHold(text: string): RuleHold | undefined {
  const lines = text.split(DELIVERY_LINE_BREAK);
  const start = lines.findIndex(isNotBlank);
  const first = lines[start];
  if (first === undefined) return undefined;
  const path = deliveryPath(first);
  return path === undefined ? undefined : { path, ruleIds: ruleIdsAfter(lines.slice(start + 1)) };
}
