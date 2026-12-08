/**
 * The prepare step between a person typing `/server:prompt a.ts "be strict"` and the one turn a
 * host sends (spec US-005): everything after the command's parts are known, and nothing after the
 * message exists.
 *
 * Each step answers the question the next one depends on, and every refusal is a notice rather than
 * a throw: the listing is asked fresh on every invocation (a host's menu may be minutes old), the
 * name must be one a person may run at all, the typed line must fill the prompt's own declaration,
 * and only then does the server see a request. The body is rendered under the same cap a message's
 * mentions are, so a prompt answering with more than a turn can carry is refused by name instead of
 * truncated.
 *
 * The host keeps the send itself (the session turn, the transcript row, the dispatch): this module
 * returns a message and its images, or the sentence that says why there is none.
 */
import type { ImageAttachment } from "#src/cost/standard-types";
import { errorMessage } from "#src/infra/errors";
import type { McpPromptAccess } from "#src/mcp/chat-access";
import { MENTION_TOTAL_MAX_CHARS } from "#src/mcp/mention-types";
import { parsePromptArgs, promptUsage } from "#src/mcp/prompt-args";
import { buildMcpPromptMessage, hasPromptContent, isPromptNameSafe, renderMcpPrompt } from "#src/mcp/prompt-message";
import type { McpPromptResult } from "#src/mcp/types";

/** What a host hands the prepare step: the command's parts, its prompt access and where the person is. */
export interface McpPromptPrepareInput {
  /** The server the command names, before the first `:`. */
  readonly serverId: string;
  /** The prompt the command names, after the first `:`. */
  readonly prompt: string;
  /** The typed argument line, exactly as typed. */
  readonly rest: string;
  readonly prompts: McpPromptAccess;
  /** The session's workdir, which every prompt call is made against. */
  readonly cwd: string;
  /** The model a refused image's note names. */
  readonly model: string;
  /** Whether the model reads images; a rejection counts as `false`. Asked only when an image part exists. */
  readonly acceptsImages: () => Promise<boolean>;
}

/** The message and images to send, or the notice to show in its place. */
export type McpPromptPrepared =
  | { readonly message: string; readonly images: readonly ImageAttachment[] }
  | { readonly notice: string };

/** What a refusal opens with, between the command and the reason it names. */
const NOT_SENT = "not sent: ";
/** How much of a server's reason a refusal keeps: one line of it, bounded. */
const REASON_MAX_CHARS = 200;

/** The slash line a preparation is for, spelled as the notices name it. */
function line(serverId: string, prompt: string): string {
  return `/${serverId}:${prompt}`;
}

/** Why nothing was sent, addressed to the command the person typed. */
function refusal(serverId: string, prompt: string, reason: string): McpPromptPrepared {
  return { notice: `prompt ${line(serverId, prompt)} ${NOT_SENT}${reason}` };
}

/** The one line of a server's reason a person is shown, bounded. */
function oneLine(reason: string): string {
  return reason.split("\n")[0].slice(0, REASON_MAX_CHARS);
}

/** Whether the answer carries a part only the model's own capability can accept. */
function hasImagePart(result: McpPromptResult): boolean {
  return result.messages.some((message) => message.content.type === "image");
}

/** Whether the model reads images, a rejection read as `false`: a probe that failed said no. */
async function readsImages(acceptsImages: () => Promise<boolean>): Promise<boolean> {
  try {
    return await acceptsImages();
  } catch {
    // An unanswerable capability is treated as "cannot read images": the prompt is still sent, and
    // each image becomes a note rather than a part the model may fail on.
    return false;
  }
}

/**
 * The body and images of a `prompts/get` answer, or the notice that says why there is nothing to
 * send. The capability is asked only when a part depends on it, so a text-only prompt never probes.
 */
async function compose(input: McpPromptPrepareInput, result: McpPromptResult): Promise<McpPromptPrepared> {
  const reads = hasImagePart(result) ? await readsImages(input.acceptsImages) : false;
  const options = { readsImages: reads, model: input.model };
  const rendered = renderMcpPrompt(result, options);
  // No messages, or nothing but empty text: the server produced nothing a person could send. Asked
  // of the parts, not of the body — the body marks an assistant message with its own label line, so
  // an answer whose every message is empty text would still render one.
  if (!hasPromptContent(result, options)) {
    return refusal(input.serverId, input.prompt, "the prompt returned no content");
  }
  if (rendered.body.length > MENTION_TOTAL_MAX_CHARS) {
    return refusal(input.serverId, input.prompt, `the prompt is longer than ${MENTION_TOTAL_MAX_CHARS} characters`);
  }
  return {
    message: buildMcpPromptMessage({
      server: input.serverId,
      name: input.prompt,
      args: input.rest.trim(),
      body: rendered.body,
    }),
    images: rendered.images,
  };
}

/**
 * The preparation itself, in the order the answers depend on one another: may this server offer
 * prompts here, is the name one a person may run, does the typed line fill the prompt's own
 * declaration, and only then the one request that costs the server work.
 */
async function attempt(input: McpPromptPrepareInput): Promise<McpPromptPrepared> {
  // Asked fresh on every invocation: a prompt the server no longer lists must not still run.
  const listed = await input.prompts.entries(input.serverId, input.cwd);
  if (listed === undefined) {
    return refusal(input.serverId, input.prompt, `MCP server "${input.serverId}" listed no prompts`);
  }
  const entry = listed.find((candidate) => candidate.name === input.prompt);
  // An unsafe name is refused as though it were not listed at all: it is never offered, so no
  // answer for it is the server's, and it must never reach the envelope's attributes.
  if (entry === undefined || !isPromptNameSafe(input.prompt)) {
    return refusal(input.serverId, input.prompt, `no prompt "${input.prompt}" on MCP server "${input.serverId}"`);
  }
  const parsed = parsePromptArgs(input.rest, entry.arguments);
  // A line the declaration cannot take is answered with how to type it, and sends nothing.
  if (!parsed.ok) return { notice: promptUsage(input.serverId, input.prompt, entry.arguments) };
  const answer = await input.prompts.get(input.serverId, input.cwd, input.prompt, parsed.args);
  if (!answer.ok) return refusal(input.serverId, input.prompt, oneLine(answer.reason));
  return compose(input, answer.result);
}

/**
 * One `/server:prompt` line, prepared for the turn: the message and images to send, or the notice
 * that says why nothing is sent. Never rejects — a host that broke the never-rejects contract still
 * costs the person a notice rather than an error row.
 */
export async function prepareMcpPrompt(input: McpPromptPrepareInput): Promise<McpPromptPrepared> {
  try {
    return await attempt(input);
  } catch (error) {
    return refusal(input.serverId, input.prompt, oneLine(errorMessage(error)));
  }
}
