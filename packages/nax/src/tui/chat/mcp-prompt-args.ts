/**
 * The positional arguments of `/server:prompt`, and the usage line shown when one is missing.
 *
 * The grammar lives in `@nathapp/nax-agent/mcp`, where every host offering MCP prompts reads it
 * the same way; this module re-exports it under the names the screen already imports, so a
 * completed prompt is one function object rather than two parsers that could drift.
 */
export { type ParsedPromptArgs, parsePromptArgs, promptUsage } from "@nathapp/nax-agent/mcp";
