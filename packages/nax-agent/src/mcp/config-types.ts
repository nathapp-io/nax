/**
 * `mcp` config types — external MCP servers (client only; nax is never a server).
 *
 * Moved from nax's `src/config/runtime-types-mcp.ts`; nax re-exports them.
 */

export type McpStage = "plan" | "run" | "setup" | "verify" | "review" | "complete" | "*";

export interface McpServerConfig {
  /** Executable spawned over stdio. Exactly one of `command` and `url` is set. */
  command?: string;
  /** A `url` endpoint: streamable HTTP unless `transport` says `"sse"`. `args` and `env` are ignored for it. */
  url?: string;
  /**
   * A `url` server's wire protocol. Absent means streamable HTTP; `"sse"` selects the
   * 2024-11-05 HTTP+SSE transport. Never present on a stdio server.
   */
  transport?: "http" | "sse";
  /** Static headers for an HTTP server (the schema always fills it; optional here for typed literals). */
  headers?: Record<string, string>;
  /** Repository hint; every {workdir} is replaced with the hop root. */
  instructions?: string;
  args: string[];
  /** Overlaid on the inherited environment; never replaces PATH wholesale. */
  env: Record<string, string>;
  /** Pipeline stages this server attaches to; `["*"]` is every stage. */
  stages: McpStage[];
  /** Optional narrowing; omitted means every locked tool is grantable. */
  allowedTools?: string[];
  /** Per-call timeout in ms. */
  timeoutMs: number;
  enabled: boolean;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}
