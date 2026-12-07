/** Vocabulary of the shared MCP connection layer (S5-5 spec §3.1). Free of SDK types. */
import type { JSONSchema } from "#src/session/tool-descriptor";

export type McpTransportConfig =
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd: string;
    }
  | {
      readonly kind: "http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      /**
       * Every request of this connection (initialize, tools/list, calls, the session DELETE) goes
       * through this `fetch` instead of the global one: how a host guards which addresses a server
       * may reach. Omitted: the global `fetch`.
       */
      readonly fetch?: typeof fetch;
    }
  | {
      /** The 2024-11-05 HTTP+SSE transport: one event stream in, one POST per outbound message. */
      readonly kind: "sse";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      /** The stream GET and every POST go through it, exactly as for `kind: "http"`. */
      readonly fetch?: typeof fetch;
    };

export interface McpToolInfo {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema;
  /**
   * Present (as `true`) only when the server annotated the tool
   * `readOnlyHint: true`. Absent in every other case, so an unannotated tool
   * keeps its `{ name, description, inputSchema }` shape. Trusted as the server
   * states it; the lock pins input schemas, not this hint.
   */
  readonly readOnly?: true;
}

export interface McpCallResult {
  readonly text: string;
  readonly isError: boolean;
  readonly bytesBeforeCap: number;
}

export interface McpCallOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** One entry of a server's `resources/list`, as the connection hands it on. */
export interface McpResourceInfo {
  readonly uri: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly description?: string;
}

/** One entry of a server's `resources/templates/list`. */
export interface McpResourceTemplateInfo {
  readonly uriTemplate: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly description?: string;
}

/** A server's resources and its resource templates, in the order the server listed them. */
export interface McpResourceList {
  readonly resources: readonly McpResourceInfo[];
  readonly templates: readonly McpResourceTemplateInfo[];
}

/**
 * A `resources/read` result in the server's order. A blob is described by its
 * decoded byte count alone: the bytes never reach the model, so the payload
 * itself is dropped here rather than carried up the layers.
 */
export type McpResourceContents = readonly (
  | { readonly uri: string; readonly mimeType?: string; readonly text: string }
  | { readonly uri: string; readonly mimeType?: string; readonly blobBytes: number }
)[];

export interface McpResourceCallOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface McpConnection {
  readonly kind: "stdio" | "http" | "sse";
  /** The stdio child process pid; null for a url transport (HTTP or SSE). Read before close() — the SDK may clear it after. */
  readonly pid: number | null;
  readonly tools: readonly McpToolInfo[];
  /**
   * The server's own `initialize` instructions — how to use it, in its words
   * (#2517). Absent when it sent none (or an empty string): an MCP server that
   * says nothing must not produce an empty prompt section.
   */
  readonly instructions?: string;
  /**
   * Whether the server declared the `resources` capability. Optional so a fake
   * connection written before resources existed still type-checks; `connectMcp`
   * always sets it.
   */
  readonly resources?: boolean;
  /**
   * `resources/list` plus `resources/templates/list`. A server that answers the
   * templates request with a JSON-RPC method-not-found error has no templates and
   * still lists its resources; any other templates failure fails the list. Each of
   * the two requests gets the whole `timeoutMs` budget.
   */
  listResources?(opts: McpResourceCallOptions): Promise<McpResourceList>;
  /** `resources/read`: the contents in the server's order, a blob as its byte count. */
  readResource?(uri: string, opts: McpResourceCallOptions): Promise<McpResourceContents>;
  /** Server-side tool errors are `isError` results; transport failures throw McpCallError. */
  call(name: string, input: unknown, opts: McpCallOptions): Promise<McpCallResult>;
  /** stdio only: called once when the process exits without close() having been called. */
  onClose(listener: (reason: string) => void): void;
  /** Idempotent. Resolves when the transport, and for stdio the process, is gone. */
  close(): Promise<void>;
}

export interface ConnectMcpOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly clientInfo: { readonly name: string; readonly version: string };
  /** stdio only: called once after spawn, before the initialize request is sent. */
  readonly onSpawn?: (pid: number) => void;
  /** stdio: how long close() waits for the process before SIGKILL. Default 3000. */
  readonly closeGraceMs?: number;
}
