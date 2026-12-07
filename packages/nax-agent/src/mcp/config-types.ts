/**
 * `mcp` config types — external MCP servers (client only; nax is never a server).
 *
 * Moved from nax's `src/config/runtime-types-mcp.ts`; nax re-exports them.
 */

export type McpStage = "plan" | "run" | "setup" | "verify" | "review" | "complete" | "*";

/**
 * A `url` server's OAuth settings. Configuration only: nothing in the agent opens a connection
 * from this — the block reaches a transport through the host's auth hook.
 *
 * The schema fills `grant`, so a parsed block always carries it and the two grants are exhaustive.
 */
export interface McpOAuthConfig {
  /** `"authorization_code"` signs a person in; `"client_credentials"` is machine sign-in. */
  grant: "authorization_code" | "client_credentials";
  /** A pre-registered client id; absent means dynamic registration at sign-in. */
  clientId?: string;
  /** `client_credentials` only: the NAME of an environment variable holding the client secret, never the secret. */
  clientSecretEnv?: string;
  /** `client_credentials` only: the authorization server's issuer URL; the secret is sent only to it. */
  issuer?: string;
  /** The scope requested at sign-in and for client credentials. */
  scope?: string;
  /** `authorization_code` only: a fixed loopback port (1-65535) for the sign-in redirect. */
  callbackPort?: number;
}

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
  /** A `url` server's OAuth settings; never present on a stdio server, and never beside a static `Authorization` header. */
  oauth?: McpOAuthConfig;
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
