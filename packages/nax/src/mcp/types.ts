/**
 * Vocabulary for the MCP server layer, now defined in `@nathapp/nax-agent/mcp`
 * (`src/mcp/server-types.ts`). nax keeps its names; the shared layer prefixes two of them
 * because its connection layer already owns `McpCallResult` and `McpConnection`.
 */
export type {
  McpServerCallResult as McpCallResult,
  McpServerConnection as McpConnection,
  McpToolDescriptor,
} from "@nathapp/nax-agent/mcp";
