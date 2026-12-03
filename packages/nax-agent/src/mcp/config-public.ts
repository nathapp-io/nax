/**
 * `@nathapp/nax-agent/mcp-config`: the MCP config schema and types alone. Light by design: it never
 * reaches the MCP SDK, so a config loader can parse an `mcp` block without loading a client
 * (`test/unit/mcp/entry-isolation.test.ts`). `@nathapp/nax-agent/mcp` re-exports the same names.
 */
export {
  MCP_DEFAULT_TIMEOUT_MS,
  MCP_SERVER_ID_RE,
  McpConfigSchema,
  McpServerSchema,
  McpStageSchema,
  parseMcpConfig,
} from "#src/mcp/config-schema";
export type { McpConfig, McpServerConfig, McpStage } from "#src/mcp/config-types";
