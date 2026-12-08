/**
 * The `<nax-mentions>` envelope a sent message carries: the trailer nax writes and the inverse a
 * resumed transcript reads. The bytes are shared with every host that attaches mention records,
 * so they live in `@nathapp/nax-agent/mcp` and this module re-exports them.
 */
export { formatMentionMessage, parseMentionMessage } from "@nathapp/nax-agent/mcp";
