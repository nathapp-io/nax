/**
 * One call attempt's helpers: the per-hop unavailable answer, the error-as-data rejection record,
 * the deadline-bounded dispatch, and the HTTP-status classifier the pool evicts on (M10).
 *
 * Split out of `pool.ts`, which sits on the 600-line source ceiling and whose `call()` is at the
 * cognitive-complexity limit: the classifier is a decision about a rejection, and it belongs beside
 * the two answers a rejection can become rather than inside the replay decision itself.
 */
import type { McpServerConfig } from "#src/mcp/config-types";
import { cancellableDelay } from "#src/mcp/delay";
import { McpCallError } from "#src/mcp/errors";
import { redactMcpReason } from "#src/mcp/redact";
import type { McpServerCallResult as McpCallResult, McpServerConnection as McpConnection } from "#src/mcp/server-types";

/** The reason an eviction for a forgotten session records. */
export const SESSION_LOST_REASON = "HTTP 404: session lost";

/**
 * The per-hop failure a call answers when no live connection could take it (spec R8).
 *
 * `dispatch: "never"` is what the answer says beyond the error: no connection existed to send
 * the call on, so nothing reached the server — the fact a caller that may not repeat its write
 * needs in order to know a retry cannot duplicate anything. `dispatched` is the opposite case: a
 * replay-safe call whose first attempt WAS sent and whose replacement could not connect. It
 * answers this same pinned message, without the marker, because that write's fate is unknown.
 */
export function unavailableForHop(serverId: string, dispatched = false): McpCallResult {
  const content = `MCP server "${serverId}" is unavailable; its tools cannot be called for this hop.`;
  const answer = { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
  return dispatched ? answer : { ...answer, dispatch: "never" };
}

/** Error AS DATA for a call a connection rejected (ADR-029 section 5, spec US-006). */
export function rejectionResult(serverId: string, error: unknown, server: McpServerConfig | undefined): McpCallResult {
  const detail = server === undefined ? String(error) : redactMcpReason(String(error), server);
  const content = `MCP server "${serverId}" is unavailable: ${detail}`;
  return { content, isError: true, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/** One dispatch's outcome: a rejected `callTool` is handed back, never thrown. */
export type Attempt =
  | { readonly ok: true; readonly result: McpCallResult }
  | { readonly ok: false; readonly error: unknown };

export interface AttemptRequest {
  readonly serverId: string;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly callOpts: { timeoutMs: number; maxBytes: number };
  readonly connection: McpConnection;
}

/**
 * Send one call under its OWN deadline, reporting a rejection instead of
 * throwing it: the caller decides whether it is retryable. The deadline lives
 * here so each retry gets a fresh one, and so the `finally` clears
 * `cancellableDelay`'s timer whichever side of the race wins (MEM-5).
 */
export async function attemptOf(request: AttemptRequest): Promise<Attempt> {
  // Belt and braces: the SDK honours `timeout` per request, but a transport
  // wedged below the protocol layer (a child that accepted the write and never
  // answers) would otherwise hold the hop open.
  const deadlineController = new AbortController();
  const deadline = cancellableDelay(request.callOpts.timeoutMs, deadlineController.signal).catch(() => {});
  try {
    const timedOut = (): McpCallResult => ({
      content: `MCP call ${request.serverId}__${request.tool} exceeded ${request.callOpts.timeoutMs}ms`,
      isError: true,
      bytesPreTruncation: 0,
    });
    // A deadline is a RESULT, not a rejection: it is never retried.
    const sent = request.connection.callTool(request.tool, request.input, request.callOpts);
    return { ok: true, result: await Promise.race([sent, deadline.then(timedOut)]) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    deadlineController.abort();
  }
}

/** The HTTP status a rejected call carried, when the connect layer recorded one. */
function callFailureStatus(error: unknown): number | undefined {
  if (!(error instanceof McpCallError)) return undefined;
  const status = error.context?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Whether a rejection means the server has forgotten this session (M10), which the pool answers by
 * evicting the connection: an HTTP 404 to a call on a url server, the streamable-HTTP answer for an
 * unknown session id. Only a url connection has a session to lose, so a stdio rejection carrying a
 * 404 is an ordinary failure; and only 404 loses one — 401 is the auth hook's, and a 5xx or a
 * network error is an open connection's ordinary failure, which keeps today's answer and cache.
 */
export function sessionLostIn(error: unknown, server: McpServerConfig | undefined): boolean {
  if (server?.url === undefined) return false;
  return callFailureStatus(error) === 404;
}
