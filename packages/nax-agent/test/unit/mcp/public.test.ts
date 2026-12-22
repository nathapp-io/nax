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

test("the mcp entry exports exactly the connection, config, lock, pool, prompt, mention and provider runtime names", () => {
  expect(Object.keys(mcp).sort()).toEqual(
    [
      ...CONFIG_NAMES,
      "DEFAULT_CLOSE_GRACE_MS",
      "MCP_CONNECT_TIMEOUT_MS",
      "MCP_DEFAULT_REPLAY_SAFETY",
      "MCP_DEFAULT_RETRY",
      "MCP_LOCK_VERSION",
      "MCP_MAX_RECONNECTS",
      "MENTION_FILE_MAX_CHARS",
      "MENTION_REFUSAL_PREFIX",
      "MENTION_TOTAL_MAX_CHARS",
      "MENTION_TRAILING_PUNCTUATION",
      "McpAuthRequiredError",
      "McpCallError",
      "McpConnectError",
      "McpOAuthSignInError",
      "McpOAuthProvider",
      "createMcpOAuthProvider",
      "createMcpClientCredentialsProvider",
      "mintMcpClientCredentialsToken",
      "safeOAuthFetch",
      "applyLock",
      "beginMcpOAuthSignIn",
      "buildMcpPromptMessage",
      "connectMcp",
      "connectMcpServer",
      "createMcpPool",
      "createMcpPromptAccess",
      "createMcpProviders",
      "createMcpResourceAccess",
      "expandMcpMentions",
      "findMentionTokens",
      "finishMcpOAuthSignIn",
      "formatMentionMessage",
      "formatMentionToken",
      "hasPromptContent",
      "instructionsHash",
      "isPromptNameSafe",
      "lineCount",
      "lockedReadOnlyTools",
      "parseMcpLock",
      "parseMcpPromptMessage",
      "parseMentionMessage",
      "parsePromptArgs",
      "prepareMcpPrompt",
      "promptUsage",
      "readMcpLockAt",
      "redactMcpReason",
      "redactMcpUrl",
      "refreshMcpOAuthSession",
      "renderMcpPrompt",
      "resourceMentionOf",
      "resourceRecord",
      "resourceRefusal",
      "resultText",
      "schemaHash",
      "toolHash",
      "wellFormedReadOnly",
    ].sort(),
  );
});

test("AC-5: the mcp entry exports the lock version and both hashing functions", () => {
  expect(mcp.MCP_LOCK_VERSION).toBe(2);
  expect([typeof mcp.toolHash, typeof mcp.instructionsHash]).toEqual(["function", "function"]);
});

test("the mcp-config entry exports exactly the config schema names, the same values as the mcp entry", () => {
  expect(Object.keys(mcpConfig).sort()).toEqual([...CONFIG_NAMES].sort());
  expect(mcpConfig.McpConfigSchema).toBe(mcp.McpConfigSchema);
});

test("neither entry exports a test seam", () => {
  expect([...Object.keys(mcp), ...Object.keys(mcpConfig)].filter((name) => name.startsWith("_"))).toEqual([]);
});
