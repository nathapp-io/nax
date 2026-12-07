/**
 * The pool's prompt operations (spec US-002): the server's prompts as data for a picker, and one
 * prompt's messages for the caller that asked for one.
 *
 * Kept apart from `pool.ts` for the reason `pool-resources.ts` is — `pool.ts` is near the 600-line
 * source ceiling — and reaching a connection only through the `entry()` the pool hands it, so a
 * prompt rides the run-scoped connection cache instead of opening its own. Nothing here goes through
 * `call()`: a prompt is not a tool call, carries no replay declaration and is never re-dispatched.
 *
 * The two operations answer in different vocabularies on purpose. A listing is a convenience for a
 * picker, so every failure costs that server its rows and nothing else — `undefined`, never a throw.
 * A single prompt is what a person asked for, so a failure is an answer saying why: error AS DATA,
 * never a throw into the turn that is filling in.
 */
import { errorMessage } from "#src/infra/errors";
import type { McpServerConfig } from "#src/mcp/config-types";
import { cancellableDelay } from "#src/mcp/delay";
import { redactMcpReason } from "#src/mcp/redact";
import type { McpServerConnection as McpConnection } from "#src/mcp/server-types";
import type { McpPromptInfo, McpPromptResult } from "#src/mcp/types";

/**
 * One `prompts/get` answer: the server's messages, or the reason they could not be had. `reason` is
 * meant to be shown — it names the server or quotes the rejection, already redacted.
 */
export type McpPromptAnswer =
  | { readonly ok: true; readonly result: McpPromptResult }
  | { readonly ok: false; readonly reason: string };

/** The two operations `createMcpPool` always implements, and which a host's own pool may implement. */
export interface McpPromptOperations {
  /**
   * The server's prompts, or `undefined` on ANY failure — a server the pool does not know or has
   * disabled, a connect that failed, a connection that never advertised `prompts` or carries no verb
   * for them, a rejection, and the listing's own deadline. Never throws.
   */
  promptEntries(
    serverId: string,
    workdir: string,
    opts: { readonly timeoutMs: number },
  ): Promise<readonly McpPromptInfo[] | undefined>;
  /** One prompt, or the reason it could not be had. Never throws. Sent once, never re-dispatched. */
  getPrompt(
    serverId: string,
    workdir: string,
    name: string,
    args: Readonly<Record<string, string>>,
    opts: { readonly timeoutMs: number },
  ): Promise<McpPromptAnswer>;
}

/**
 * One `prompts/list` under its OWN deadline, answered as the server listed it or as `undefined`.
 *
 * The deadline lives here for the same reason a tool call attempt's does: the `finally` clears
 * `cancellableDelay`'s timer whichever side of the race wins (MEM-5). A listing that ran out of time
 * is never re-sent — it has no side effect to lose, and the caller asks again on its own next attempt.
 */
async function listPromptsUnderDeadline(args: {
  connection: McpConnection;
  /** The connection's own verb, unbound: `call` supplies the receiver. */
  list: NonNullable<McpConnection["listPrompts"]>;
  timeoutMs: number;
}): Promise<readonly McpPromptInfo[] | undefined> {
  const deadlineController = new AbortController();
  const deadline = cancellableDelay(args.timeoutMs, deadlineController.signal).catch(() => {});
  try {
    // The deadline answers the same absence a failure does: no rows for this server this time.
    const sent = args.list.call(args.connection, { timeoutMs: args.timeoutMs });
    return await Promise.race([sent, deadline.then(() => undefined)]);
  } finally {
    deadlineController.abort();
  }
}

/**
 * One `prompts/get` under its OWN deadline, answered as data either way.
 *
 * The deadline is the pool's, not the transport's: a connection's own SDK timeout is a longer
 * backstop, so the answer arrives at the budget the caller set. A prompt that runs out of time is
 * never re-sent — the answer says so instead, because the caller cannot tell whether the server
 * already produced the messages.
 */
async function getPromptUnderDeadline(args: {
  connection: McpConnection;
  /** The connection's own verb, unbound: `call` supplies the receiver. */
  get: NonNullable<McpConnection["getPrompt"]>;
  name: string;
  promptArgs: Readonly<Record<string, string>>;
  timeoutMs: number;
}): Promise<McpPromptAnswer> {
  const deadlineController = new AbortController();
  const deadline = cancellableDelay(args.timeoutMs, deadlineController.signal).catch(() => {});
  try {
    const timedOut: McpPromptAnswer = {
      ok: false,
      reason: `MCP prompt get ${args.name} failed: timed out after ${args.timeoutMs} ms`,
    };
    const sent = args.get
      .call(args.connection, args.name, args.promptArgs, { timeoutMs: args.timeoutMs })
      .then((result): McpPromptAnswer => ({ ok: true, result }));
    return await Promise.race([sent, deadline.then(() => timedOut)]);
  } finally {
    deadlineController.abort();
  }
}

/**
 * Why a `prompts/get` was rejected, in the server's own words. `errorMessage` runs first: an
 * `Error`'s own message is the text, never `String(error)`, which would prefix `Error: `. Then the
 * server's configured secrets are removed — a rejection routinely quotes the url or the header it
 * was sent with, and this sentence is shown to a person.
 */
function rejectionReason(error: unknown, server: McpServerConfig | undefined): string {
  const message = errorMessage(error);
  return server === undefined ? message : redactMcpReason(message, server);
}

export function createPromptOperations(args: {
  /** The pool's `entry()`: the connection for a key, connecting on demand. */
  entry: (serverId: string, workdir: string) => Promise<{ readonly connection: McpConnection } | undefined>;
  servers: Readonly<Record<string, McpServerConfig>>;
}): McpPromptOperations {
  /**
   * The connection a prompt request goes on, or `undefined` where none can take it. `entry()` itself
   * may reject on the host's own pre-connect gate (nax: the trust backstop), so the rejection is
   * answered here as the same absence a failed connect leaves: these operations never throw, and a
   * host's refusal must not end the turn that is filling in a picker.
   */
  async function reach(serverId: string, workdir: string): Promise<McpConnection | undefined> {
    try {
      return (await args.entry(serverId, workdir))?.connection;
    } catch {
      // A refusal and a failed connect are the same fact to a caller: no connection to ask.
      return undefined;
    }
  }

  return {
    async promptEntries(serverId, workdir, opts) {
      try {
        const connection = await reach(serverId, workdir);
        if (connection === undefined) return undefined;
        // The capability decides, exactly as it does for a resource listing: a verb without it is
        // not the server's offer, and `undefined` is what the caller shows as "no rows".
        const list = connection.prompts === true ? connection.listPrompts : undefined;
        if (list === undefined) return undefined;
        return await listPromptsUnderDeadline({ connection, list, timeoutMs: opts.timeoutMs });
      } catch {
        // Absence IS this operation's answer: the caller shows no rows for the server and asks again
        // later. Nothing here may end the turn that is filling in.
        return undefined;
      }
    },

    async getPrompt(serverId, workdir, name, promptArgs, opts) {
      const connection = await reach(serverId, workdir);
      if (connection === undefined) return { ok: false, reason: `MCP server "${serverId}" is unavailable` };
      try {
        // The capability and the verb are read inside the guard: a connection whose accessor throws
        // is a failure like any other, and this operation owes its caller a reason, not a rejection.
        const get = connection.prompts === true ? connection.getPrompt : undefined;
        if (get === undefined) return { ok: false, reason: `MCP server "${serverId}" offers no prompts` };
        return await getPromptUnderDeadline({ connection, get, name, promptArgs, timeoutMs: opts.timeoutMs });
      } catch (error) {
        return { ok: false, reason: rejectionReason(error, args.servers[serverId]) };
      }
    },
  };
}
