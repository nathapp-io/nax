/**
 * An MCP prompt as nax chat sends one: the server's messages flattened into a single user turn
 * inside an `<mcp-prompt>` envelope, with the images the model may actually read attached beside
 * it. The envelope's inverse is here too, so a resumed transcript reads the same body a live turn
 * sent.
 *
 * The rules themselves live in `@nathapp/nax-agent/mcp` — every host that offers MCP prompts
 * needs the same bytes, the same image limits and the same envelope — so this module is a
 * re-export rather than a copy, and `@/chat` keeps the names its callers already use.
 */
export {
  buildMcpPromptMessage,
  hasPromptContent,
  isPromptNameSafe,
  type McpPromptEnvelope,
  parseMcpPromptMessage,
  type RenderedMcpPrompt,
  type RenderMcpPromptOptions,
  renderMcpPrompt,
} from "@nathapp/nax-agent/mcp";
