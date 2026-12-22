/**
 * `@nathapp/nax-agent/mcp`: the shared MCP connection layer (S5-5 spec §3.1).
 * Never imported from the root entry, so `@nathapp/nax-agent` alone never loads
 * the MCP SDK.
 */

export {
  createMcpPromptAccess,
  createMcpResourceAccess,
  type McpAccessInput,
  type McpPromptAccess,
  type McpResourceAccess,
} from "#src/mcp/chat-access";
export type { McpConfig, McpServerConfig, McpStage } from "#src/mcp/config-public";
export {
  MCP_DEFAULT_TIMEOUT_MS,
  MCP_SERVER_ID_RE,
  McpConfigSchema,
  McpServerSchema,
  McpStageSchema,
  parseMcpConfig,
} from "#src/mcp/config-public";
export type { McpOAuthConfig } from "#src/mcp/config-types";
export { connectMcp, DEFAULT_CLOSE_GRACE_MS } from "#src/mcp/connect";
export { McpAuthRequiredError, McpCallError, McpConnectError } from "#src/mcp/errors";
export {
  applyLock,
  instructionsHash,
  lockedReadOnlyTools,
  MCP_LOCK_VERSION,
  type McpLockFile,
  parseMcpLock,
  readMcpLockAt,
  schemaHash,
  toolHash,
  type WithheldTool,
  wellFormedReadOnly,
} from "#src/mcp/lock";
export { formatMentionMessage, parseMentionMessage } from "#src/mcp/mention-envelope";
export {
  expandMcpMentions,
  type McpMentionExpandOptions,
  type MentionExpandBudget,
  type MentionTokenHook,
} from "#src/mcp/mention-expand";
export {
  lineCount,
  type ResourceMention,
  resourceMentionOf,
  resourceRecord,
  resourceRefusal,
} from "#src/mcp/mention-resources";
export { findMentionTokens, formatMentionToken } from "#src/mcp/mention-tokens";
export {
  type ExpandedMentions,
  MENTION_FILE_MAX_CHARS,
  MENTION_REFUSAL_PREFIX,
  MENTION_TOTAL_MAX_CHARS,
  MENTION_TRAILING_PUNCTUATION,
  type MentionRecord,
  type MentionStatus,
  type MentionToken,
  type ParsedMentionMessage,
} from "#src/mcp/mention-types";
export { type SafeOAuthFetchOptions, safeOAuthFetch } from "#src/mcp/oauth-guard";
export {
  createMcpClientCredentialsProvider,
  type McpClientCredentialsOptions,
  type McpMintedToken,
  mintMcpClientCredentialsToken,
} from "#src/mcp/oauth-machine";
export {
  createMcpOAuthProvider,
  McpOAuthProvider,
  type McpOAuthProviderOptions,
} from "#src/mcp/oauth-provider";
export { type McpOAuthRefreshInput, refreshMcpOAuthSession } from "#src/mcp/oauth-refresh";
export {
  type McpOAuthEntry,
  type McpOAuthPendingSignIn,
  McpOAuthSignInError,
  type McpOAuthStore,
} from "#src/mcp/oauth-types";
export {
  beginMcpOAuthSignIn,
  finishMcpOAuthSignIn,
  type McpOAuthBeginInput,
  type McpOAuthBegun,
  type McpOAuthFinishInput,
} from "#src/mcp/oauth-web";
export {
  createMcpPool,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_DEFAULT_REPLAY_SAFETY,
  MCP_DEFAULT_RETRY,
  MCP_MAX_RECONNECTS,
  type McpPool,
  type McpPoolCallOptions,
  type McpReplaySafety,
  type McpServerEvent,
} from "#src/mcp/pool";
export type { McpPromptAnswer } from "#src/mcp/pool-prompts";
export { type ParsedPromptArgs, parsePromptArgs, promptUsage } from "#src/mcp/prompt-args";
export {
  buildMcpPromptMessage,
  hasPromptContent,
  isPromptNameSafe,
  type McpPromptEnvelope,
  parseMcpPromptMessage,
  type RenderedMcpPrompt,
  type RenderMcpPromptOptions,
  renderMcpPrompt,
} from "#src/mcp/prompt-message";
export {
  type McpPromptPrepared,
  type McpPromptPrepareInput,
  prepareMcpPrompt,
} from "#src/mcp/prompt-prepare";
export { createMcpProviders, type McpWithheldEntry } from "#src/mcp/provider";
export { redactMcpReason, redactMcpUrl } from "#src/mcp/redact";
export { resultText } from "#src/mcp/result-text";
export { connectMcpServer, type McpServerConnectDeps } from "#src/mcp/server-connect";
export type { McpServerCallResult, McpServerConnection, McpToolDescriptor } from "#src/mcp/server-types";
export type {
  ConnectMcpOptions,
  McpAuthHook,
  McpCallOptions,
  McpCallResult,
  McpConnection,
  McpPromptArgument,
  McpPromptContent,
  McpPromptInfo,
  McpPromptMessage,
  McpPromptResult,
  McpResourceContents,
  McpResourceList,
  McpToolInfo,
  McpTransportConfig,
  McpUnauthorizedContext,
} from "#src/mcp/types";
