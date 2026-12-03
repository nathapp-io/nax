/**
 * `mcp` config block — external MCP servers the native agent may call tools on.
 *
 * The schema lives in `@nathapp/nax-agent/mcp-config` (`src/mcp/config-schema.ts`) so an embedder parses a
 * repository's `mcp` block exactly as nax does; nax re-exports it here for its config loader.
 */
export {
  MCP_DEFAULT_TIMEOUT_MS,
  MCP_SERVER_ID_RE,
  McpConfigSchema,
  McpServerSchema,
  McpStageSchema,
} from "@nathapp/nax-agent/mcp-config";
