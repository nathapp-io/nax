/**
 * A server's resources and a `resources/read` result as model-facing text (spec US-002). The precedent
 * for a pure formatter beside the connection layer is `result-text.ts`; the pool owns the byte cap.
 *
 * Both list headers are always present, with `(0)` when the server listed nothing, so an agent can tell
 * "no resources" from a truncated or missing answer. A blob is rendered by its decoded byte count alone:
 * the payload never reaches the model.
 */
import type { McpResourceContents, McpResourceList } from "#src/mcp/types";

const REDACTED_NONE = "(no contents)";

/** An absent part and an empty one read the same: the server sent nothing worth printing. */
const present = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

interface ListLine {
  readonly uri: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly description?: string;
}

/** `- <uri>  <name>`, then ` (<mimeType>)`, then `: <description>`, each only when the server sent it. */
function listLine(line: ListLine): string {
  const mimeType = present(line.mimeType);
  const description = present(line.description);
  const type = mimeType === undefined ? "" : ` (${mimeType})`;
  const about = description === undefined ? "" : `: ${description}`;
  return `- ${line.uri}  ${line.name}${type}${about}`;
}

export function formatResourceList(list: McpResourceList): string {
  return [
    `Resources (${list.resources.length}):`,
    ...list.resources.map((resource) => listLine(resource)),
    `Resource templates (${list.templates.length}):`,
    ...list.templates.map((template) =>
      listLine({
        uri: template.uriTemplate,
        name: template.name,
        mimeType: template.mimeType,
        description: template.description,
      }),
    ),
  ].join("\n");
}

/** `--- <uri> (<mimeType>) ---`: the mimeType sits before the closing dashes, when the item has one. */
function contentHeader(uri: string, mimeType: string | undefined): string {
  const type = present(mimeType);
  return type === undefined ? `--- ${uri} ---` : `--- ${uri} (${type}) ---`;
}

/** One block per item, in the server's order, separated by a single newline. */
export function formatResourceContents(contents: McpResourceContents): string {
  if (contents.length === 0) return REDACTED_NONE;
  return contents
    .map((item) => {
      const header = contentHeader(item.uri, item.mimeType);
      // `blobBytes` is the decoded length the connection layer measured; the blob itself is never here.
      const body = "text" in item ? item.text : `[binary content, ${item.blobBytes} bytes, not shown]`;
      return `${header}\n${body}`;
    })
    .join("\n");
}
