/**
 * What each tool provider says about using its tools (#2517), rendered as system
 * prompt text in up to two sections.
 *
 * `## nax tools` holds the `static` providers: text nax or the embedding host
 * writes. It is rendered in full, because a rule that is cut or dropped is a rule
 * the model never sees (#3291). A provider that quotes files from disk bounds and
 * flattens what it quotes (the skills and agents indexes do).
 *
 * `## MCP servers` holds everything else: what each MCP server said about itself
 * in its `initialize` result. Those instructions come from an external process,
 * exactly like a `discovered` provider tool's description, so they are the same
 * prompt-injection surface. They are capped twice. Per server, so one verbose
 * server cannot crowd its neighbours out of the section. In total, so the
 * section's context cost stays bounded on every hop — the tax nax#1991's
 * context-burn report is about. A cut per-server text says so with
 * `…(truncated)`; a server that does not fit the total is dropped whole and the
 * section says how many were (a half-rendered set of instructions is worse than
 * one that admits it is incomplete). It comes first: an ACP agent reads this text
 * from its MCP client, which may cut it, and the bounded section is the one that fits.
 *
 * Control characters are stripped from both, not trusted (`provider-sanitize.ts`):
 * nax's own text quotes skill and agent files from disk. Line breaks and tabs are
 * kept, because instructions are prose and a tab or a list break is formatting the
 * author meant to send.
 */

import type { ProviderKind } from "./provider-types.ts";

/**
 * One provider's instructions as it reported them. Only `kind: "static"` is exempt
 * from the caps: an entry that does not say what it is counts as a server's.
 */
type ProviderInstructionEntry = {
  readonly providerId: string;
  readonly kind?: ProviderKind;
  readonly text: string;
};

export const MCP_INSTRUCTIONS_MAX_CHARS_PER_SERVER = 2000;
export const MCP_INSTRUCTIONS_MAX_CHARS_TOTAL = 6000;

const OWN_SECTION_HEADING = "## nax tools";
const MCP_SECTION_HEADING = "## MCP servers";
const TRUNCATION_MARKER = "…(truncated)";

// C0 controls except tab (\u0009) and newline (\u000A), plus DEL. Carriage return
// (\u000D) is NOT exempt: it is a line-break-ish byte that no MCP server needs in
// prompt text, and keeping it would let a CRLF body smuggle a bare CR into the
// system prompt.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control bytes is the point of this regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

/**
 * Caps text at `max` code POINTS, so a cut never splits a surrogate pair the
 * way `String.prototype.slice` would. The marker is added on top of the cap:
 * a cut text is `max` characters of content plus the note that it was cut.
 */
function capText(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max).join("")}${TRUNCATION_MARKER}`;
}

/** One provider's heading and its text, control characters stripped. */
function providerBlock(entry: ProviderInstructionEntry, cap: (text: string) => string): string {
  return `### ${entry.providerId}\n${cap(entry.text.replace(CONTROL_CHARS, ""))}`;
}

/** nax's own section: every entry, in full. */
function ownSection(entries: readonly ProviderInstructionEntry[]): string {
  return [OWN_SECTION_HEADING, ...entries.map((entry) => providerBlock(entry, (text) => text))].join("\n\n");
}

/**
 * The servers' section, capped. Per-server <= total, so the first server always
 * fits and a non-empty input always renders at least one server.
 */
function mcpSection(entries: readonly ProviderInstructionEntry[]): string {
  const blocks: string[] = [];
  let total = 0;
  for (const entry of entries) {
    const block = providerBlock(entry, (text) => capText(text, MCP_INSTRUCTIONS_MAX_CHARS_PER_SERVER));
    if (total + block.length > MCP_INSTRUCTIONS_MAX_CHARS_TOTAL) break;
    total += block.length;
    blocks.push(block);
  }
  const omitted = entries.length - blocks.length;
  const tail = omitted === 0 ? "" : `\n\n(instructions omitted for ${omitted} more MCP server(s))`;
  return [MCP_SECTION_HEADING, ...blocks].join("\n\n") + tail;
}

/**
 * The sections that have an entry, the servers' first and each in provider order, or
 * `undefined` when there is nothing to say — an empty section would spend prompt on
 * a heading with no content under it.
 */
export function renderProviderInstructions(entries: readonly ProviderInstructionEntry[]): string | undefined {
  const own = entries.filter((entry) => entry.kind === "static");
  const servers = entries.filter((entry) => entry.kind !== "static");
  const sections = [...(servers.length > 0 ? [mcpSection(servers)] : []), ...(own.length > 0 ? [ownSection(own)] : [])];
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}
