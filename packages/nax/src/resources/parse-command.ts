import { basename } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { readResourceFrontmatter } from "./frontmatter";
import { qualifyResourceName, resourceError, SKILL_NAME_RE } from "./parse-shared";
import type { CommandResource, ResourceDiagnostic, ResourceOrigin } from "./types";

/** YAML treats [msg] as a sequence; command hints use that spelling as literal text. */
function argumentHint(text: string, value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const block = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(text)?.[1];
  return block?.match(/^argument-hint:[ \t]*(\[[^\r\n]*?\])[ \t]*(?:#.*)?$/m)?.[1];
}

/** A Markdown heading line: one to six `#`, then its text (a space after the hashes optional). */
const HEADING = /^#{1,6}\s*(.*)$/;
/** A code fence opener or closer. */
const FENCE = /^(```|~~~)/;
/** Template syntax, not prose: an argument placeholder, a file reference, or a shell line. */
const TEMPLATE_SYNTAX = /^(\$ARGUMENTS\b|\$\d|@\S|!`)/;
const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";

/** The body's lines that a reader sees as text: outside fences and HTML comments, non-blank. */
function visibleLines(body: string): readonly string[] {
  const visible: string[] = [];
  let inFence = false;
  let inComment = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (inComment) {
      inComment = !line.includes(COMMENT_CLOSE);
    } else if (FENCE.test(line)) {
      inFence = !inFence;
    } else if (line.startsWith(COMMENT_OPEN)) {
      inComment = !line.includes(COMMENT_CLOSE);
    } else if (!inFence && line !== "") {
      visible.push(line);
    }
  }
  return visible;
}

/**
 * The description a command with none of its own shows: the body's first prose line, or the
 * first heading's text when the body has no prose, or none. A command file often opens with a
 * title heading, and the line under it says more about what it does. Code, comments and
 * template syntax (`$ARGUMENTS`, `@file`, `` !`cmd` ``) are never prose.
 */
function bodyDescription(body: string): string | undefined {
  const lines = visibleLines(body);
  const prose = lines.find((line) => !HEADING.test(line) && !TEMPLATE_SYNTAX.test(line));
  if (prose !== undefined) return prose;
  return lines.map((line) => HEADING.exec(line)?.[1]?.trim()).find((text) => text !== undefined && text !== "");
}

/** The frontmatter's description when it says something, otherwise the body's own. */
function commandDescription(value: unknown, body: string): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  return bodyDescription(body);
}

export function parseCommandFile(
  path: string,
  text: string,
  origin: ResourceOrigin,
): { resource: CommandResource } | { diagnostic: ResourceDiagnostic } {
  try {
    const parsed = readResourceFrontmatter(text);
    if ("error" in parsed) return resourceError(path, origin, parsed.error);
    const name = basename(path, ".md");
    if (!SKILL_NAME_RE.test(name)) return resourceError(path, origin, `Invalid command name in ${path}`);
    const description = commandDescription(parsed.data.description, parsed.body);
    const hint = argumentHint(text, parsed.data["argument-hint"]);
    return {
      resource: {
        kind: "command",
        name,
        qualifiedName: qualifyResourceName(name, origin),
        template: parsed.body,
        path,
        origin,
        ...(description === undefined ? {} : { description }),
        ...(hint === undefined ? {} : { argumentHint: hint }),
      },
    };
  } catch (error) {
    return resourceError(path, origin, `Cannot parse ${path}: ${errorMessage(error)}`);
  }
}
