/**
 * One MCP server connection for nax, through the server layer's connector in
 * `@nathapp/nax-agent/mcp` (`src/mcp/server-connect.ts`): nax announces itself as `nax`, and keeps
 * `_mcpClientDeps` as the seam its tests use to fake the shared connection layer.
 *
 * nax also reads one failure the shared layer can only pass through: a server that refuses the
 * connection for scope (`403 insufficient_scope`, streamable HTTP) has told the reader exactly which
 * setting to change and — for a server someone signs in to — that a new sign-in is needed. That is a
 * nax decision (which server, which grant), so it is made here, on the error's cause chain.
 */
import { InsufficientScopeError } from "@modelcontextprotocol/client";
import {
  connectMcp as connectSharedMcp,
  connectMcpServer as connectSharedServer,
  type McpAuthHook,
  McpAuthRequiredError,
} from "@nathapp/nax-agent/mcp";
import { mcpScopeDemand } from "./oauth-hook";
import type { McpConnection } from "./types";

/** Injectable seam (mirrors the ACP bridge's `connect` dep): unit tests fake the shared layer here. */
export const _mcpClientDeps: { connect: typeof connectSharedMcp } = { connect: connectSharedMcp };

/** How far a failure's cause chain is walked: a cycle, or a pathologically long chain, stops here. */
const CAUSE_CHAIN_LIMIT = 10;

/**
 * The error behind `error`, as nax's connect layers chain it: the original sits in `context.cause` of
 * the `McpConnectError` each of them builds, and anything else in the runtime's own `cause`.
 */
function causeOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const wrapped = error as { context?: unknown; cause?: unknown };
  const context = typeof wrapped.context === "object" && wrapped.context !== null ? wrapped.context : undefined;
  if (context !== undefined && "cause" in context && context.cause !== undefined) return context.cause;
  return wrapped.cause;
}

/** The scope refusal `error` carries, if any: the transports throw it, so two wraps sit above it. */
function insufficientScopeIn(error: unknown): InsufficientScopeError | undefined {
  let current: unknown = error;
  for (let hop = 0; hop < CAUSE_CHAIN_LIMIT; hop++) {
    if (current instanceof InsufficientScopeError) return current;
    const next = causeOf(current);
    if (next === undefined || next === null || next === current) return undefined;
    current = next;
  }
  return undefined;
}

/**
 * A connect refused for scope, answered with what a person can do about it — and as a sign-in demand,
 * so the pool spends one attempt and caches nothing. `auth` is the credential nax built for this
 * server, which is what says whether a new sign-in is part of the answer (`mcpScopeDemand`).
 */
function scopeDemand(args: { serverId: string; auth?: McpAuthHook }, error: unknown): McpAuthRequiredError | undefined {
  const scope = insufficientScopeIn(error);
  if (scope === undefined) return undefined;
  return new McpAuthRequiredError(mcpScopeDemand(args.serverId, args.auth, scope.requiredScope), {
    stage: "mcp",
    serverId: args.serverId,
    cause: error,
  });
}

export async function connectMcpServer(args: Parameters<typeof connectSharedServer>[0]): Promise<McpConnection> {
  try {
    // Read at call time, so a test that swaps `_mcpClientDeps.connect` reaches this connect.
    return await connectSharedServer(
      { ...args, clientName: "nax" },
      { connect: (config, opts) => _mcpClientDeps.connect(config, opts) },
    );
  } catch (error) {
    // Every other failure keeps the wrap the shared layer gave it: it is an outage, not a scope to widen.
    throw scopeDemand(args, error) ?? error;
  }
}
