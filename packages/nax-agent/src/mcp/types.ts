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
