/**
 * Run-scoped MCP connections for nax, keyed by (serverId, workdir). The pool itself lives in
 * `@nathapp/nax-agent/mcp` (`src/mcp/pool.ts`); nax supplies what is nax's: its folder-trust check
 * before a server is spawned in a workdir (US-005), its client name, and its connector (whose
 * `_mcpClientDeps` seam the tests fake).
 */
import { createMcpPool as createSharedPool } from "@nathapp/nax-agent/mcp";
import { assertTrusted } from "@/trust";
import { connectMcpServer } from "./client";
import { createNaxMcpAuth } from "./oauth-hook";

export {
  MCP_CONNECT_TIMEOUT_MS,
  MCP_DEFAULT_REPLAY_SAFETY,
  MCP_DEFAULT_RETRY,
  MCP_MAX_RECONNECTS,
  type McpPool,
  type McpPoolCallOptions,
  type McpReplaySafety,
  type McpServerEvent,
  redactMcpReason,
  redactMcpUrl,
} from "@nathapp/nax-agent/mcp";

type SharedPoolOptions = Parameters<typeof createSharedPool>[0];

export function createMcpPool(
  opts: Omit<SharedPoolOptions, "auth" | "beforeConnect" | "connectServer" | "clientName">,
): ReturnType<typeof createSharedPool> {
  return createSharedPool({
    ...opts,
    beforeConnect: (workdir) => assertTrusted(workdir, "mcp"),
    connectServer: connectMcpServer,
    clientName: "nax",
    auth: createNaxMcpAuth,
  });
}
