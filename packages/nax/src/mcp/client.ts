/**
 * One MCP server connection for nax, through the server layer's connector in
 * `@nathapp/nax-agent/mcp` (`src/mcp/server-connect.ts`): nax announces itself as `nax`, and keeps
 * `_mcpClientDeps` as the seam its tests use to fake the shared connection layer.
 */
import { connectMcp as connectSharedMcp, connectMcpServer as connectSharedServer } from "@nathapp/nax-agent/mcp";
import type { McpConnection } from "./types";

/** Injectable seam (mirrors the ACP bridge's `connect` dep): unit tests fake the shared layer here. */
export const _mcpClientDeps: { connect: typeof connectSharedMcp } = { connect: connectSharedMcp };

export function connectMcpServer(args: Parameters<typeof connectSharedServer>[0]): Promise<McpConnection> {
  // Read at call time, so a test that swaps `_mcpClientDeps.connect` reaches this connect.
  return connectSharedServer(
    { ...args, clientName: "nax" },
    { connect: (config, opts) => _mcpClientDeps.connect(config, opts) },
  );
}
