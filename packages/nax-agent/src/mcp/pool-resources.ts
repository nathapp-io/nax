/**
 * The pool's resource operations (spec US-002), and its structured listing (US-001), kept apart from
 * `pool.ts`'s replay machinery because a resource request is the one dispatch the pool never sends
 * twice: there is no replay declaration, no replacement connection and no second attempt to reason
 * about.
 *
 * Split out of `pool.ts` rather than inlined: `pool.ts` was already at 536 lines, and the source
 * file-size ceiling is 600. Nothing here reaches inside the pool — it reads a connection through the
 * `entry()` the pool hands it, and answers in the pool's own result vocabulary: model-facing text with
 * errors as data for the three operations, and the server's own list, or an absence, for the listing.
 */
import { errorMessage } from "#src/infra/errors";
import type { McpServerConfig } from "#src/mcp/config-types";
import { cancellableDelay } from "#src/mcp/delay";
import { redactMcpReason } from "#src/mcp/redact";
import { formatResourceContents, formatResourceList } from "#src/mcp/resource-text";
import type { McpServerCallResult as McpCallResult, McpServerConnection as McpConnection } from "#src/mcp/server-types";
import type { McpResourceList } from "#src/mcp/types";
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

/**
 * The server's resources as DATA, for a host that shows them before any of them is read (spec US-001).
 *
 * Separate from {@link McpResourceOperations} because it answers the server's own `McpResourceList`
 * rather than model-facing text, and answers `undefined` rather than an error result: a listing is a
 * convenience for a picker, so every failure costs it that server's rows and nothing else. Kept out of
 * the package's exported names on purpose — it is reachable only as a member of the exported `McpPool`.
 */
export interface McpResourceListing {
  /**
   * The resources and templates the server listed, or `undefined` when no listing can be had: a server
   * the pool does not know or has disabled, a connect that failed, a connection that never advertised
   * `resources` or carries no verb for them, a rejection, and the listing's own deadline. Never throws.
   */
  resourceEntries(
    serverId: string,
    workdir: string,
    opts: { readonly timeoutMs: number },
  ): Promise<McpResourceList | undefined>;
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
 *
 * The result is then cut to the caller's `maxBytes` like any other answer. Error text is
 * SERVER-controlled — a 10,000-byte rejection is the server's choice of length, not the caller's —
 * so without the cut the failure path would be the one reply that escapes the result budget.
 */
function resourceFailureResult(error: unknown, server: McpServerConfig | undefined, maxBytes: number): McpCallResult {
  const message = errorMessage(error);
  // Redact BEFORE the cut: the cap can then never leave a partial secret behind.
  const content = server === undefined ? message : redactMcpReason(message, server);
  return cappedResult(content, maxBytes, true);
}

/**
 * A text answer cut to the caller's byte cap, with `bytesPreTruncation` always the full length.
 *
 * Every resource answer goes through here, the failures included: a rejection's text is
 * server-controlled, and a deadline's carries the caller's own URI, so neither may be the one reply that
 * escapes the budget the caller set. `cutToByteCap` lands on a codepoint boundary and appends nothing:
 * the cap is unconditional, exactly as it is for a tool result — this answer carries no truncation
 * marker line.
 */
function cappedResult(text: string, maxBytes: number, isError: boolean): McpCallResult {
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    content: bytes <= maxBytes ? text : cutToByteCap(text, maxBytes),
    isError,
    bytesPreTruncation: bytes,
  };
}

/**
 * An answer the POOL built before any request was sent — `unavailable` (no connection could take the
 * request) and `offers no resources` (a live one carries no resource verb) — cut to the caller's
 * `maxBytes` like everything else the resource path returns.
 *
 * These answers are not server text, but they quote the server id and are answered on the same call, so
 * they belong to the same budget: a caller that asked for 16 bytes must not receive 34. The pool's own
 * fields survive the cut (`isError`, and `dispatch: "never"` on the unavailable answer — a resource
 * request that never reached the wire), and `bytesPreTruncation` stays the FULL length exactly as the
 * pool set it.
 */
function cappedAnswer(answer: McpCallResult, maxBytes: number): McpCallResult {
  return { ...answer, ...cappedResult(answer.content, maxBytes, answer.isError) };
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
    // It goes through the same cap, because this message quotes the caller's URI.
    const timedOut = (): McpCallResult => cappedResult(args.deadlineContent, args.maxBytes, true);
    const sent = args.send().then((text) => cappedResult(text, args.maxBytes, false));
    return await Promise.race([sent, deadline.then(timedOut)]);
  } catch (error) {
    return resourceFailureResult(error, args.server, args.maxBytes);
  } finally {
    deadlineController.abort();
  }
}

/**
 * One `resources/list` under its OWN deadline, answered as the server listed it or as `undefined`.
 *
 * The deadline lives here for the same reason a tool call attempt's does: the `finally` clears
 * `cancellableDelay`'s timer whichever side of the race wins (MEM-5). A listing that ran out of time is
 * never re-sent — a listing has no side effect to lose, so a second send would only repeat work the
 * caller has already given up on, and the caller asks again on its own next attempt.
 */
async function listEntries(args: {
  connection: McpConnection;
  /** The connection's own verb, unbound: `call` supplies the receiver. */
  list: NonNullable<McpConnection["listResources"]>;
  timeoutMs: number;
}): Promise<McpResourceList | undefined> {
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

export function createResourceOperations(args: {
  /** The pool's `entry()`: the connection for a key, connecting on demand. */
  entry: (serverId: string, workdir: string) => Promise<{ readonly connection: McpConnection } | undefined>;
  servers: Readonly<Record<string, McpServerConfig>>;
  /** The pool's own per-hop failure: no connection existed to take the request. */
  unavailable: (serverId: string) => McpCallResult;
}): McpResourceOperations & McpResourceListing {
  /**
   * The connection a request goes on, or the answer that replaces it: the pool's pinned unavailable
   * result when nothing connects, and `offers no resources` when the live connection either never
   * advertised the capability or carries no verb for it. Both answers are cut to the caller's
   * `maxBytes` on the way out, like every other answer on this path.
   */
  async function reach<F>(
    serverId: string,
    workdir: string,
    maxBytes: number,
    verb: (connection: McpConnection) => F | undefined,
  ): Promise<{ connection: McpConnection; forward: F } | { answer: McpCallResult }> {
    const held = await args.entry(serverId, workdir);
    if (held === undefined) return { answer: cappedAnswer(args.unavailable(serverId), maxBytes) };
    const forward = held.connection.resources === true ? verb(held.connection) : undefined;
    if (forward === undefined) return { answer: cappedAnswer(noResourcesResult(serverId), maxBytes) };
    return { connection: held.connection, forward };
  }

  return {
    async resources(serverId, workdir) {
      return (await args.entry(serverId, workdir))?.connection.resources === true;
    },

    async listResources(serverId, workdir, opts) {
      const reached = await reach(serverId, workdir, opts.maxBytes, (connection) => connection.listResources);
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
      const reached = await reach(serverId, workdir, opts.maxBytes, (connection) => connection.readResource);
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

    /**
     * The structured listing, dispatched once and answered as data either way. It does NOT go through
     * `reach()`, whose answers are the text operations' results: a listing that cannot be had is an
     * absence, so nothing here is capped, formatted or reported as an error.
     */
    async resourceEntries(serverId, workdir, opts) {
      try {
        const held = await args.entry(serverId, workdir);
        if (held === undefined) return undefined;
        const { connection } = held;
        // The capability decides, exactly as it does for the text operations: a verb without it is not
        // the server's offer, and `undefined` is what the caller shows as "no rows".
        const list = connection.resources === true ? connection.listResources : undefined;
        if (list === undefined) return undefined;
        return await listEntries({ connection, list, timeoutMs: opts.timeoutMs });
      } catch {
        // Absence IS this operation's answer (spec US-001: `undefined` on any failure). The caller shows
        // no rows for the server and asks again later; nothing here may end the turn that is filling in.
        return undefined;
      }
    },
  };
}
