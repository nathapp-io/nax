/**
 * Vocabulary of the MCP server layer (pool, lock, providers), above the connection layer in `types.ts`.
 *
 * Deliberately free of SDK types. Moved from nax's `src/mcp/types.ts`; the connection layer already owns
 * the names `McpCallResult` and `McpConnection`, so these carry a `Server` prefix and nax re-exports them
 * under its old names.
 */
import type { McpPromptInfo, McpPromptResult, McpResourceContents, McpResourceList } from "#src/mcp/types";
import type { JSONSchema } from "#src/session/tool-descriptor";

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema;
  /**
   * The server's own `readOnlyHint: true`, carried from the shared layer. Untrusted
   * on its own: `createMcpProviders` honours it only when the lock also lists the tool.
   */
  readonly readOnly?: true;
}

export interface McpServerCallResult {
  readonly content: string;
  /** Error AS DATA (ADR-029 section 5) — never a throw for a server-side failure. */
  readonly isError: boolean;
  /** Result size before the maxBytes slice, so elision is visible in the ledger. */
  readonly bytesPreTruncation: number;
  /**
   * Whether the call reached the server at all. Absent means it may have: a deadline or a
   * transport error is an interruption of something that was sent. `"never"` is the other fact —
   * no live connection could take the call, so nothing was written to the wire and a caller
   * holding a write it may not repeat can safely send it again.
   */
  readonly dispatch?: "never";
}

export interface McpServerConnection {
  readonly instructions?: string;
  readonly serverId: string;
  readonly workdir: string;
  /** Child pid, for the runtime's PidRegistry. Null before start or after close. */
  readonly pid: number | null;
  listTools(): Promise<readonly McpToolDescriptor[]>;
  /**
   * The connection layer's `resources` capability flag, forwarded. Optional for the
   * same reason it is there: a fake written before resources existed still type-checks.
   */
  readonly resources?: boolean;
  /** The connection layer's `listResources`, forwarded under this layer's own timeout budget. */
  listResources?(opts: { timeoutMs: number }): Promise<McpResourceList>;
  /** The connection layer's `readResource`, forwarded under this layer's own timeout budget. */
  readResource?(uri: string, opts: { timeoutMs: number }): Promise<McpResourceContents>;
  /** The connection layer's `prompts` capability flag, forwarded. Optional for the same reason. */
  readonly prompts?: boolean;
  /** The connection layer's `listPrompts`, forwarded under this layer's own timeout budget. */
  listPrompts?(opts: { timeoutMs: number }): Promise<readonly McpPromptInfo[]>;
  /** The connection layer's `getPrompt`, forwarded under this layer's own timeout budget. */
  getPrompt?(
    name: string,
    args: Readonly<Record<string, string>>,
    opts: { timeoutMs: number },
  ): Promise<McpPromptResult>;
  callTool(
    name: string,
    input: Record<string, unknown>,
    opts: { timeoutMs: number; maxBytes: number },
  ): Promise<McpServerCallResult>;
  /**
   * Called once when the transport or process goes away without `close()` having been
   * called — including when that happened before this listener was registered. A stdio
   * process exit and a url transport close both report here.
   */
  onClose(listener: (reason: string) => void): void;
  close(): Promise<void>;
}
