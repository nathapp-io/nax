/**
 * The resource branch of the mention grammar: which token names an MCP resource, and what each
 * answer becomes as a record.
 *
 * Shared with every host that mentions a resource, so it lives in `@nathapp/nax-agent/mcp`. The
 * read call, the dedup, the rejection guard and the message total cap stay in the expander — nax's
 * file hook is on the other side of that same budget.
 */
export {
  lineCount,
  type ResourceMention,
  resourceMentionOf,
  resourceRecord,
  resourceRefusal,
} from "@nathapp/nax-agent/mcp";
