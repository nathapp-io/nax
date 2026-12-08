/**
 * The resource branch of the mention grammar: which token names an MCP resource, and what each
 * read answer becomes as a record.
 *
 * Pure functions only, and an import direction that stays one-way: this module reads the
 * vocabulary in `mention-types.ts` and the call result's type, while the host's expander imports
 * from here. The read call, the dedup, the rejection guard and the message total cap all stay in
 * the expander.
 */
import {
  MENTION_REFUSAL_PREFIX,
  MENTION_TRAILING_PUNCTUATION,
  type MentionRecord,
  type MentionToken,
} from "#src/mcp/mention-types";
import type { McpServerCallResult } from "#src/mcp/server-types";

/** What separates the server id from the uri in `@<server>:<uri>`. */
const SERVER_SEPARATOR = ":";
/** How much of a server's own error text reaches the transcript, in characters. */
const REFUSAL_REASON_MAX_CHARS = 200;
/** What a refusal says when the server's error text opened with an empty line. */
const NO_REASON = "no reason given";
const NEWLINE = "\n";

/** A token that names one resource of one attached server. */
export interface ResourceMention {
  readonly serverId: string;
  /** The uri the read asks for: the typed uri with trailing sentence punctuation stripped. */
  readonly uri: string;
  /**
   * The uri exactly as typed. Equal to `uri` when the token was quoted or nothing was stripped;
   * differing means a listed uri that really ends in ")" or "?" can still be retried as typed.
   */
  readonly verbatim: string;
}

/**
 * The Grammar: split the token's path at its FIRST ":".
 *
 * The token is a resource mention only when the part before that separator is an id the host
 * attached AND the part after it is non-empty — after stripping, for an unquoted token. Every
 * other token, including `@docs:` and `@docs:.`, is a file mention, resolved exactly as before.
 */
export function resourceMentionOf(token: MentionToken, ids: readonly string[]): ResourceMention | undefined {
  const split = token.path.indexOf(SERVER_SEPARATOR);
  if (split < 0) return undefined;
  const serverId = token.path.slice(0, split);
  const verbatim = token.path.slice(split + 1);
  if (verbatim === "" || !ids.includes(serverId)) return undefined;
  const uri = token.quoted ? verbatim : verbatim.replace(MENTION_TRAILING_PUNCTUATION, "");
  return uri === "" ? undefined : { serverId, uri, verbatim };
}

/**
 * Resolution steps 3-4: an answer that arrived is either content to attach — whole, or the prefix
 * the server kept before its own `maxBytes` slice — or a refusal carrying the server's first line.
 *
 * Server text is untrusted and multi-line, so only that first line is read here, and only up to
 * the transcript's budget; the full text never reaches a note.
 */
export function resourceRecord(path: string, answer: McpServerCallResult): MentionRecord {
  if (answer.isError) return resourceRefusal(path, reasonOf(answer.content));
  const body = answer.content;
  // A character is at least one byte, so a body within the byte cap is within the character cap.
  const bytes = Buffer.byteLength(body, "utf8");
  if (answer.bytesPreTruncation > bytes) {
    return { path, status: "cut", note: `first ${bytes} of ${answer.bytesPreTruncation} bytes`, body };
  }
  return { path, status: "attached", note: `${lineCount(body)} lines`, body };
}

/** Resolution step 5: a read that rejected or could not be sent, as the transcript's refusal. */
export function resourceRefusal(path: string, reason: string): MentionRecord {
  return { path, status: "refused", note: `${MENTION_REFUSAL_PREFIX}${reason}`, body: "" };
}

/** Newlines, plus a final unterminated line; an empty text has none. */
export function lineCount(text: string): number {
  if (text === "") return 0;
  const newlines = text.split(NEWLINE).length - 1;
  return text.endsWith(NEWLINE) ? newlines : newlines + 1;
}

/** The server's first line, cut to the transcript's budget; an empty one says nothing was given. */
function reasonOf(content: string): string {
  const first = content.split(NEWLINE)[0] ?? "";
  return first === "" ? NO_REASON : first.slice(0, REFUSAL_REASON_MAX_CHARS);
}
