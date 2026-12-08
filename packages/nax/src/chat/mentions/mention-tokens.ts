/**
 * The textual `@path` grammar. Purely textual — whether a token resolves to a real file is
 * decided later, by the expander — and shared with every host that mentions an MCP resource,
 * so the token shape lives in `@nathapp/nax-agent/mcp` and this module re-exports it.
 */
export { findMentionTokens, formatMentionToken } from "@nathapp/nax-agent/mcp";
