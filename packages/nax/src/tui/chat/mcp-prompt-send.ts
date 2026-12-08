/**
 * The screen's prepare step for `/server:prompt`: everything between a person typing
 * `/docs:review a.ts` and the one turn the screen sends, and nothing after it.
 *
 * The step itself lives in `@nathapp/nax-agent/mcp` as `prepareMcpPrompt`, because every host
 * offering MCP prompts asks it the same four questions in the same order and shows the same
 * notices. This module re-exports it under the names the screen already imports — including the
 * function object itself, so the screen calls the shared implementation and not a wrapper.
 */
export {
  type McpPromptPrepared as McpPromptSendResult,
  type McpPromptPrepareInput as McpPromptSendInput,
  prepareMcpPrompt as prepareMcpPromptSend,
} from "@nathapp/nax-agent/mcp";
