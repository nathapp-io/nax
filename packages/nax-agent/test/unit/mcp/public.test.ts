/**
 * The public `@nathapp/nax-agent/mcp` and `@nathapp/nax-agent/mcp-config` entries: exactly the names an
 * embedder builds MCP tools from (connection layer, config schema, lock check, pool, providers), and no
 * `_` test seam.
 */
import { expect, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import * as mcpConfig from "@nathapp/nax-agent/mcp-config";

const CONFIG_NAMES = [
  "MCP_DEFAULT_TIMEOUT_MS",
  "MCP_SERVER_ID_RE",
  "McpConfigSchema",
  "McpServerSchema",
  "McpStageSchema",
  "parseMcpConfig",
];

test("the mcp entry exports exactly the connection, config, lock, pool, prompt and provider runtime names", () => {
  expect(Object.keys(mcp).sort()).toEqual(
    [
      ...CONFIG_NAMES,
      "DEFAULT_CLOSE_GRACE_MS",
      "MCP_CONNECT_TIMEOUT_MS",
      "MCP_DEFAULT_REPLAY_SAFETY",
      "MCP_DEFAULT_RETRY",
      "MCP_MAX_RECONNECTS",
      "McpAuthRequiredError",
      "McpCallError",
      "McpConnectError",
      "applyLock",
      "buildMcpPromptMessage",
      "connectMcp",
      "connectMcpServer",
      "createMcpPool",
      "createMcpProviders",
      "hasPromptContent",
      "isPromptNameSafe",
      "lockedReadOnlyTools",
      "parseMcpLock",
      "parseMcpPromptMessage",
      "parsePromptArgs",
      "promptUsage",
      "readMcpLockAt",
      "redactMcpReason",
      "redactMcpUrl",
      "renderMcpPrompt",
      "resultText",
      "schemaHash",
      "wellFormedReadOnly",
    ].sort(),
  );
});

test("the mcp-config entry exports exactly the config schema names, the same values as the mcp entry", () => {
  expect(Object.keys(mcpConfig).sort()).toEqual([...CONFIG_NAMES].sort());
  expect(mcpConfig.McpConfigSchema).toBe(mcp.McpConfigSchema);
});

test("neither entry exports a test seam", () => {
  expect([...Object.keys(mcp), ...Object.keys(mcpConfig)].filter((name) => name.startsWith("_"))).toEqual([]);
});
