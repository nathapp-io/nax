/**
 * The pool's resource operations (spec US-002), kept apart from `pool.ts`'s replay machinery because a
 * resource request is the one dispatch the pool never sends twice: there is no replay declaration, no
 * replacement connection and no second attempt to reason about.
 *
 * Split out of `pool.ts` rather than inlined: `pool.ts` was already at 536 lines, and the source
 * file-size ceiling is 600. Nothing here reaches inside the pool — it reads a connection through the
 * `entry()` the pool hands it, and answers in the pool's own result vocabulary.
 */
import { errorMessage } from "#src/infra/errors";
import type { McpServerConfig } from "#src/mcp/config-types";
import { cancellableDelay } from "#src/mcp/delay";
import { redactMcpReason } from "#src/mcp/redact";
import { formatResourceContents, formatResourceList } from "#src/mcp/resource-text";
import type { McpServerCallResult as McpCallResult, McpServerConnection as McpConnection } from "#src/mcp/server-types";
import { cutToByteCap } from "#src/tools/truncate";

/**
 * A resource request's budget, and nothing else: the server's own deadline for the request, and the byte
 * cap on the text the model reads. There is no replay declaration because the pool never re-dispatches a
 * resource request — a read has no side effect to lose, so a second send would only repeat the work.
 */
export interface McpPoolResourceOptions {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** The three operations `createMcpPool` always implements, and which a host's own pool may implement. */
export interface McpResourceOperations {
  /**
   * Whether the server advertises the `resources` capability. Connects on demand, exactly as
   * `listTools` does; false for a server the pool does not know, a disabled one, and one that never
   * advertised resources.
   */
  resources(serverId: string, workdir: string): Promise<boolean>;
  /** The server's resources and templates as text. Error AS DATA, never a throw. */
  listResources(serverId: string, workdir: string, opts: McpPoolResourceOptions): Promise<McpCallResult>;
  /** One resource by URI, as text. Error AS DATA, never a throw. */
  readResource(serverId: string, workdir: string, uri: string, opts: McpPoolResourceOptions): Promise<McpCallResult>;
}

/** The answer for a live connection that cannot serve resources: it never advertised them, or cannot. */
function noResourcesResult(serverId: string): McpCallResult {
  const content = `MCP server "${serverId}" offers no resources`;
  return { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/**
 * Error AS DATA for a resource request. The `content` is the failure text alone — the connection layer's
 * own `MCP resource read <uri> failed: …` message, redacted — so the answer carries no second, misleading
 * "server unavailable" prefix on top of it. `errorMessage` runs first: an `Error`'s own message is the
 * text, never `String(error)`, which would prefix `Error: `.
 */
function resourceFailureResult(error: unknown, server: McpServerConfig | undefined): McpCallResult {
  const message = errorMessage(error);
  const content = server === undefined ? message : redactMcpReason(message, server);
  return { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/** A formatted resource text, cut to the caller's byte cap; `bytesPreTruncation` is the full length. */
function resourceTextResult(text: string, maxBytes: number): McpCallResult {
  const bytes = Buffer.byteLength(text, "utf8");
  // `cutToByteCap` lands on a codepoint boundary and appends nothing: the cap is unconditional here,
  // exactly as it is for a tool result — this answer carries no truncation marker line.
  return {
    content: bytes <= maxBytes ? text : cutToByteCap(text, maxBytes),
    isError: false,
    bytesPreTruncation: bytes,
  };
}

/**
 * One resource request under its OWN deadline, answered as data either way.
 *
 * The deadline lives here for the same reason a tool call attempt's does: the `finally` clears
 * `cancellableDelay`'s timer whichever side of the race wins (MEM-5). A request that runs out of time is
 * never re-sent — the answer says so instead.
 */
async function sendResource(args: {
  server: McpServerConfig | undefined;
  timeoutMs: number;
  maxBytes: number;
  /** What a request that ran out of time answers, in the caller's own words. */
  deadlineContent: string;
  send: () => Promise<string>;
}): Promise<McpCallResult> {
  const deadlineController = new AbortController();
  const deadline = cancellableDelay(args.timeoutMs, deadlineController.signal).catch(() => {});
  try {
    // A deadline is a RESULT, not a rejection: like a tool call's, it is dispatched once and reported.
    const timedOut: McpCallResult = { content: args.deadlineContent, isError: true, bytesPreTruncation: 0 };
    const sent = args.send().then((text) => resourceTextResult(text, args.maxBytes));
    return await Promise.race([sent, deadline.then(() => timedOut)]);
  } catch (error) {
    return resourceFailureResult(error, args.server);
  } finally {
    deadlineController.abort();
  }
}

export function createResourceOperations(args: {
  /** The pool's `entry()`: the connection for a key, connecting on demand. */
  entry: (serverId: string, workdir: string) => Promise<{ readonly connection: McpConnection } | undefined>;
  servers: Readonly<Record<string, McpServerConfig>>;
  /** The pool's own per-hop failure: no connection existed to take the request. */
  unavailable: (serverId: string) => McpCallResult;
}): McpResourceOperations {
  /**
   * The connection a request goes on, or the answer that replaces it: the pool's pinned unavailable
   * result when nothing connects, and `offers no resources` when the live connection either never
   * advertised the capability or carries no verb for it.
   */
  async function reach<F>(
    serverId: string,
    workdir: string,
    verb: (connection: McpConnection) => F | undefined,
  ): Promise<{ connection: McpConnection; forward: F } | { answer: McpCallResult }> {
    const held = await args.entry(serverId, workdir);
    if (held === undefined) return { answer: args.unavailable(serverId) };
    const forward = held.connection.resources === true ? verb(held.connection) : undefined;
    if (forward === undefined) return { answer: noResourcesResult(serverId) };
    return { connection: held.connection, forward };
  }

  return {
    async resources(serverId, workdir) {
      return (await args.entry(serverId, workdir))?.connection.resources === true;
    },

    async listResources(serverId, workdir, opts) {
      const reached = await reach(serverId, workdir, (connection) => connection.listResources);
      if ("answer" in reached) return reached.answer;
      const { connection, forward } = reached;
      return sendResource({
        server: args.servers[serverId],
        timeoutMs: opts.timeoutMs,
        maxBytes: opts.maxBytes,
        deadlineContent: `MCP resource list failed: timed out after ${opts.timeoutMs} ms`,
        send: async () => formatResourceList(await forward.call(connection, { timeoutMs: opts.timeoutMs })),
      });
    },

    async readResource(serverId, workdir, uri, opts) {
      const reached = await reach(serverId, workdir, (connection) => connection.readResource);
      if ("answer" in reached) return reached.answer;
      const { connection, forward } = reached;
      return sendResource({
        server: args.servers[serverId],
        timeoutMs: opts.timeoutMs,
        maxBytes: opts.maxBytes,
        deadlineContent: `MCP resource read ${uri} failed: timed out after ${opts.timeoutMs} ms`,
        send: async () => formatResourceContents(await forward.call(connection, uri, { timeoutMs: opts.timeoutMs })),
      });
    },
  };
}
