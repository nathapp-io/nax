/**
 * One `ToolProvider` per configured MCP server, built by `@nathapp/nax-agent/mcp`
 * (`src/mcp/provider.ts`). nax supplies what is nax's: its lock (`.nax/mcp-lock.json`, then the
 * global lock, through `resolveMcpLock`) and its refresh instruction (`nax mcp lock`).
 */
import { createMcpProviders as createSharedProviders } from "@nathapp/nax-agent/mcp";
import { MCP_LOCK_REFRESH_COMMAND, resolveMcpLock } from "./lock";

export type { McpWithheldEntry } from "@nathapp/nax-agent/mcp";

type SharedProviderArgs = Parameters<typeof createSharedProviders>[0];

export function createMcpProviders(
  args: Omit<SharedProviderArgs, "readLock" | "lockRefreshHint"> & {
    /** Seam for tests; defaults to resolving `.nax/mcp-lock.json` and then the global lock. */
    readLock?: SharedProviderArgs["readLock"];
  },
): ReturnType<typeof createSharedProviders> {
  return createSharedProviders({
    ...args,
    readLock: args.readLock ?? resolveMcpLock,
    lockRefreshHint: MCP_LOCK_REFRESH_COMMAND,
  });
}
