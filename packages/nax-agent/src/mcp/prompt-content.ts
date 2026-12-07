/**
 * The SDK's prompt content, in nax's own vocabulary (`McpPromptContent`). Kept out of
 * `connect.ts` for the same reason `result-text.ts` is: the connection file maps verbs, this
 * file maps one answer's parts, and the 600-line ceiling applies to both.
 *
 * Two shapes are lossy on purpose. An audio part and a blob resource reach the model as a
 * note about what the server sent, never as bytes, so each keeps its decoded byte count and
 * drops the payload — exactly what `readResource` does with a blob.
 */
import type { ContentBlock } from "@modelcontextprotocol/client";
import type { McpPromptContent } from "#src/mcp/types";

/** The decoded length of a base64 payload, without keeping the payload. */
function decodedBytes(base64: string): number {
  return Buffer.from(base64, "base64").length;
}

/**
 * One part of one prompt message. The SDK has already validated the wire shape, so the
 * switch covers every variant it can produce and needs no fallback.
 */
export function toPromptContent(content: ContentBlock): McpPromptContent {
  switch (content.type) {
    case "text":
      return { type: "text", text: content.text };
    case "image":
      return { type: "image", mimeType: content.mimeType, data: content.data };
    case "audio":
      return { type: "audio", mimeType: content.mimeType, bytes: decodedBytes(content.data) };
    case "resource_link":
      return { type: "resource_link", uri: content.uri, name: content.name };
    case "resource":
      return "text" in content.resource
        ? { type: "resource", uri: content.resource.uri, text: content.resource.text }
        : { type: "resource", uri: content.resource.uri, blobBytes: decodedBytes(content.resource.blob) };
  }
}
