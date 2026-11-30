/**
 * Tool titles — the readable names a tool card and an approval card give the same tool.
 *
 * A provider tool is a name with `__` and a non-empty part on each side of the first one
 * (`github__create_issue`): the part before it is the provider and the part after is the tool.
 * Its title reads `<provider> · <tool>` with the separators the two names use read as spaces,
 * so `nax-workflow__chain_stop` reads as `nax workflow · chain stop`. A `nax-jobs` launch keeps
 * the words the approval card already used (`nax bot fix`), so the transcript and the card
 * agree.
 *
 * `isProviderTool` is the one definition of a provider tool: everything that asks the question
 * — the card's title, its argument and (US-003) its result summary — asks it here.
 */

/** The prefix of `nax-jobs`' tools: nax's own job launcher, not an MCP server. */
export const JOB_TOOL_PREFIX = "nax-jobs__";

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

/** What separates a provider's name from its tool's name. */
const PROVIDER_SEPARATOR = "__";

/** What separates the provider from the tool in a readable title. */
const TITLE_SEPARATOR = " · ";

/** The parts of a `provider__tool` name. */
interface ProviderParts {
  readonly provider: string;
  readonly tool: string;
}

/** A run of spaces: what reading the separators as spaces can leave behind. */
const SPACE_RUN = / {2,}/g;

/** `-` in a provider's name: a word separator, not part of the word. */
const PROVIDER_WORD_SEPARATOR = /-/g;

/** `_` in a tool's name: a word separator, not part of the word. */
const TOOL_WORD_SEPARATOR = /_/g;

/**
 * A name's provider and tool, or undefined when it is not `provider__tool`: no `__`, or an
 * empty part on either side of the first one (`__get`, `acme__`, `__proto__`).
 */
function providerParts(name: string): ProviderParts | undefined {
  const at = name.indexOf(PROVIDER_SEPARATOR);
  if (at <= 0) return undefined;
  const tool = name.slice(at + PROVIDER_SEPARATOR.length);
  return tool === "" ? undefined : { provider: name.slice(0, at), tool };
}

/** A name with its separate words read as spaces, and the runs of spaces they leave collapsed. */
function readableWords(name: string, separator: RegExp): string {
  return name.replace(separator, " ").replace(SPACE_RUN, " ");
}

/**
 * The title of a `nax-jobs` launch tool (`nax-jobs__bot_fix` -> `nax bot fix`), or undefined
 * for a tool of another provider and for a `nax-jobs` tool that launches nothing (`list`).
 */
export function jobLaunchTitle(tool: string): string | undefined {
  if (!tool.startsWith(JOB_TOOL_PREFIX)) return undefined;
  return JOB_CARD_TITLES.get(tool.slice(JOB_TOOL_PREFIX.length));
}

/** Whether a name is `provider__tool`: it has a `__` with a non-empty part on each side of the first one. */
export function isProviderTool(name: string): boolean {
  return providerParts(name) !== undefined;
}

/** A provider tool's readable title, or undefined for a name that is not `provider__tool`. */
export function providerToolTitle(tool: string): string | undefined {
  const launch = jobLaunchTitle(tool);
  if (launch !== undefined) return launch;
  const parts = providerParts(tool);
  if (parts === undefined) return undefined;
  const provider = readableWords(parts.provider, PROVIDER_WORD_SEPARATOR);
  const name = readableWords(parts.tool, TOOL_WORD_SEPARATOR);
  return `${provider}${TITLE_SEPARATOR}${name}`.trim();
}
