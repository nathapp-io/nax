/** What the model and the person are told when a call names an MCP tool the lock withheld. */
import { namespacedToolName } from "@nathapp/nax-agent";
import type { McpWithheldEntry } from "@/mcp";

function qualifiedName(entry: McpWithheldEntry): string | undefined {
  try {
    return namespacedToolName(entry.serverId, entry.name);
  } catch {
    // A name the session could never have advertised cannot be what the model called.
    return undefined;
  }
}

/**
 * The reason a call to `toolName` is refused because the MCP lock withheld it, or undefined when no
 * withheld tool has that name. A withheld tool is never advertised, so without this the call fails
 * as an unknown tool and nothing points at `nax mcp lock`.
 */
export function withheldToolReason(withheld: readonly McpWithheldEntry[], toolName: string): string | undefined {
  const match = withheld.find((entry) => qualifiedName(entry) === toolName);
  if (match === undefined) return undefined;
  const why =
    match.reason === "schema-changed" ? "its schema changed since it was locked" : "it is not in the MCP lock";
  return `Tool "${toolName}" is withheld by the MCP lock: ${why}. Run \`nax mcp lock\` to approve it.`;
}

/** `withheldToolReason` over a chat's MCP state, read live: the lock withholds tools as providers resolve. */
export function withheldReasonOf(mcp: {
  withheld(): readonly McpWithheldEntry[];
}): (toolName: string) => string | undefined {
  return (toolName) => withheldToolReason(mcp.withheld(), toolName);
}
