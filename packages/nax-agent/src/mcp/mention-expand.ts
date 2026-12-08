/**
 * The mention expander a host shares with nax chat (spec US-006): one pass over US-003's tokens,
 * in typed order, where the resource branch runs first, every other token goes to the host's own
 * hook, and both branches charge ONE budget.
 *
 * Nothing here touches a filesystem. Locating a file, the repo boundary, the git-ignore check and
 * images from files are a host's business, reached through `other` — which is why the module is
 * exportable at all: a host that re-implemented this loop would keep a second copy of the grammar,
 * the limits and the refusal wording, and the two copies would drift.
 *
 * The budget is the shared part. `capTotal` charges a record's body against the message total and
 * answers a `path-only` record when it no longer fits; `addImage` appends an image in typed order.
 * A host's hook calls the same budget it is handed, so a resource read and a hook record are
 * counted together rather than each against a private total.
 *
 * The expander never rejects: a rejected read or a rejected hook becomes a `refused` record for the
 * token's path, and every remaining token is still expanded.
 */
import type { ImageAttachment } from "#src/cost/standard-types";
import { errorMessage } from "#src/infra/errors";
import type { McpResourceAccess } from "#src/mcp/chat-access";
import { formatMentionMessage } from "#src/mcp/mention-envelope";
import { type ResourceMention, resourceMentionOf, resourceRecord, resourceRefusal } from "#src/mcp/mention-resources";
import { findMentionTokens } from "#src/mcp/mention-tokens";
import {
  type ExpandedMentions,
  MENTION_FILE_MAX_CHARS,
  MENTION_TOTAL_MAX_CHARS,
  type MentionRecord,
  type MentionToken,
} from "#src/mcp/mention-types";
import type { McpServerCallResult } from "#src/mcp/server-types";

/** What a record over the message total cap becomes: the path travels, the body does not. */
const PATH_ONLY_MESSAGE_TOO_LARGE = "path only: message too large";

/**
 * The one budget both branches charge: the message total cap and the images a mention attached.
 * A host's hook calls it directly; the resource branch calls it from here.
 */
export interface MentionExpandBudget {
  /** Applies the message total cap: the record itself when it fits (and charges it), else a path-only record. */
  capTotal(record: MentionRecord): MentionRecord;
  /** Appends an image the record attached; images keep typed order. */
  addImage(image: ImageAttachment): void;
}

/** Resolves a token that is not a resource mention; undefined leaves it plain text. */
export type MentionTokenHook = (token: MentionToken, budget: MentionExpandBudget) => Promise<MentionRecord | undefined>;

/** Where a mention is being resolved, and who resolves the tokens this module does not. */
export interface McpMentionExpandOptions {
  readonly workdir: string;
  /** Absent: no token is a resource mention. */
  readonly resources?: McpResourceAccess;
  /** Absent: a non-resource token stays plain text. */
  readonly other?: MentionTokenHook;
}

/** What one pass accumulates: the characters charged, the images added and the uris already read. */
interface ExpandState {
  /** Characters of record bodies kept so far; the running total the cap bounds. */
  chars: number;
  /** The images collected so far, in the order their mentions were typed. */
  readonly images: ImageAttachment[];
  /** The `<server>:<uri>` keys already recorded, so a repeat sends no read. */
  readonly seenResources: Set<string>;
}

/** What resolving one token needs: the caller's options, the pass's state and the shared budget. */
interface ExpandContext {
  readonly options: McpMentionExpandOptions;
  readonly state: ExpandState;
  readonly budget: MentionExpandBudget;
}

/**
 * Expand every resolvable token in `text` into at most one record, in the order typed.
 *
 * Never rejects: a token no branch resolves stays plain text, and a branch that fails becomes a
 * `refused` record while the remaining tokens are still processed.
 */
export async function expandMcpMentions(text: string, options: McpMentionExpandOptions): Promise<ExpandedMentions> {
  const state: ExpandState = { chars: 0, images: [], seenResources: new Set() };
  const ctx: ExpandContext = { options, state, budget: createBudget(state) };
  const records: MentionRecord[] = [];
  for (const token of findMentionTokens(text)) {
    const record = await expandToken(token, ctx);
    if (record !== undefined) records.push(record);
  }
  const message = formatMentionMessage(text, records);
  // Absent rather than empty: a host that sends no image must not build an image part.
  return state.images.length === 0 ? { message, records } : { message, records, images: state.images };
}

/**
 * Resolve one token. The resource branch runs first and wins a tie: a token whose server id the
 * host attached is the server's, and the hook never sees it.
 */
async function expandToken(token: MentionToken, ctx: ExpandContext): Promise<MentionRecord | undefined> {
  const resources = ctx.options.resources;
  if (resources !== undefined) {
    const mention = resourceMentionOf(token, resources.ids);
    if (mention !== undefined) return expandResource(resources, mention, ctx);
  }
  return resolveWithHook(token, ctx);
}

/** The host's own branch, with its rejection becoming a refusal for the path the token carries. */
async function resolveWithHook(token: MentionToken, ctx: ExpandContext): Promise<MentionRecord | undefined> {
  const other = ctx.options.other;
  if (other === undefined) return undefined;
  try {
    // Wrapped rather than awaited directly: the hook's contract is a promise, and a host that
    // breaks it with a plain record still resolves here instead of throwing out of the expander.
    return await Promise.resolve(other(token, ctx.budget));
  } catch (err) {
    return resourceRefusal(token.path, errorMessage(err));
  }
}

/**
 * One record per distinct `<server>:<uri>`, read through the server's own access handle.
 *
 * The stripped uri is tried first because that is what sentence punctuation leaves behind. Only a
 * failed stripped read that actually lost characters is retried verbatim, so a listed uri ending in
 * ")" or "?" still resolves, and the first refusal is the one recorded when both reads fail. A
 * rejection is never retried: nothing was learned from it.
 */
async function expandResource(
  resources: McpResourceAccess,
  mention: ResourceMention,
  ctx: ExpandContext,
): Promise<MentionRecord | undefined> {
  const path = `${mention.serverId}:${mention.uri}`;
  if (ctx.state.seenResources.has(path)) return undefined;
  ctx.state.seenResources.add(path);
  const workdir = ctx.options.workdir;
  // The per-mention cap is a byte cap for a resource: a character is at least one byte, so the
  // body still fits the character cap a file mention would be held to.
  const maxBytes = MENTION_FILE_MAX_CHARS;
  try {
    const answer = await resources.read(mention.serverId, workdir, mention.uri, maxBytes);
    if (!answer.isError || mention.uri === mention.verbatim) return chargedRecord(path, answer, ctx.budget);
    const verbatim = await resources.read(mention.serverId, workdir, mention.verbatim, maxBytes);
    return verbatim.isError
      ? chargedRecord(path, answer, ctx.budget)
      : chargedRecord(`${mention.serverId}:${mention.verbatim}`, verbatim, ctx.budget);
  } catch (err) {
    return resourceRefusal(path, errorMessage(err));
  }
}

/** A refusal carries no body, so only content the message keeps is charged against its total cap. */
function chargedRecord(path: string, answer: McpServerCallResult, budget: MentionExpandBudget): MentionRecord {
  const record = resourceRecord(path, answer);
  return record.status === "refused" ? record : budget.capTotal(record);
}

/** The one budget both branches charge: one running character total and one image list. */
function createBudget(state: ExpandState): MentionExpandBudget {
  return {
    capTotal(record) {
      if (state.chars + record.body.length > MENTION_TOTAL_MAX_CHARS) {
        return { path: record.path, status: "path-only", note: PATH_ONLY_MESSAGE_TOO_LARGE, body: "" };
      }
      state.chars += record.body.length;
      return record;
    },
    addImage(image) {
      state.images.push(image);
    },
  };
}
