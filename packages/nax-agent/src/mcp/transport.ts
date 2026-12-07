/**
 * The SDK transport for one McpTransportConfig (S5-5 spec §3.1). The only file
 * besides connect.ts that imports the SDK. stdio: the env is an overlay on the
 * SDK's default environment (passing it explicitly keeps PATH if a later SDK
 * stops merging), and stderr is piped with a bounded tail kept for
 * connect-failure messages, never inherited (stdout may carry ACP frames).
 * http: streamable HTTP with the configured headers. sse: the deprecated HTTP+SSE transport, with
 * the same headers and the same injected fetch. Both carry the config's `auth` hook as the SDK's
 * `authProvider`: a token per request, and a 401 handed back to the hook before one retry.
 */
import {
  type AuthProvider,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type Transport,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { McpTransportConfig } from "#src/mcp/types";

export const STDERR_TAIL_BYTES = 512;

/** A url transport's config: the two kinds that carry an auth hook. */
type UrlConfig = Extract<McpTransportConfig, { kind: "http" | "sse" }>;

/**
 * `AuthProvider.onUnauthorized`'s context, which the SDK does not export: the parameter type of the
 * member itself, so it cannot drift from the SDK's.
 */
type SdkUnauthorizedContext = Parameters<NonNullable<AuthProvider["onUnauthorized"]>>[0];

export interface TransportHandle {
  readonly transport: Transport;
  readonly pid: () => number | null;
  readonly stderrTail: () => string;
  /** http: DELETE the MCP session, best effort. */
  readonly terminate?: () => Promise<void>;
}

function stdioHandle(config: Extract<McpTransportConfig, { kind: "stdio" }>): TransportHandle {
  const transport = new StdioClientTransport({
    command: config.command,
    args: [...config.args],
    env: { ...getDefaultEnvironment(), ...config.env },
    cwd: config.cwd,
    stderr: "pipe",
  });
  let tail = Buffer.alloc(0);
  transport.stderr?.on("data", (chunk: Buffer) => {
    const joined = Buffer.concat([tail, chunk]);
    tail = joined.subarray(Math.max(0, joined.length - STDERR_TAIL_BYTES));
  });
  return { transport, pid: () => transport.pid, stderrTail: () => tail.toString("utf8") };
}

/**
 * The host's hook as the SDK's `AuthProvider`: `token` is read before every request, and
 * `onUnauthorized` (when the hook has one) is awaited on a 401 before the transport retries once.
 * The context it is given carries the connection's own injected `fetch` — not the SDK's
 * `ctx.fetchFn`, which wraps the transport's `requestInit` and would carry the server's static
 * headers to whatever address the hook contacts.
 *
 * Both members are called ON the hook (`hook.token()`, `onUnauthorized.call(hook, …)`), never
 * detached. A hook is a plain object or a class instance, and a class that keeps its token on
 * `this` and replaces it on a 401 — the natural `McpAuthHook` implementation — would otherwise
 * read `undefined` for `this` and fail the very 401 it was asked to answer.
 */
function authProvider(config: UrlConfig): AuthProvider | undefined {
  const hook = config.auth;
  if (hook === undefined) return undefined;
  const onUnauthorized = hook.onUnauthorized;
  return {
    token: () => hook.token(),
    ...(onUnauthorized === undefined
      ? {}
      : {
          onUnauthorized: async (ctx: SdkUnauthorizedContext): Promise<void> =>
            await onUnauthorized.call(hook, {
              response: ctx.response,
              serverUrl: ctx.serverUrl,
              fetch: config.fetch ?? globalThis.fetch,
            }),
        }),
  };
}

/** The transport options a url config shares: its static headers, its fetch and its auth hook. */
function urlOptions(config: UrlConfig): {
  requestInit: { headers: Record<string, string> };
  fetch?: typeof fetch;
  authProvider?: AuthProvider;
} {
  const provider = authProvider(config);
  return {
    requestInit: { headers: { ...config.headers } },
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
    ...(provider === undefined ? {} : { authProvider: provider }),
  };
}

function httpHandle(config: Extract<McpTransportConfig, { kind: "http" }>): TransportHandle {
  const transport = new StreamableHTTPClientTransport(new URL(config.url), urlOptions(config));
  return {
    transport,
    pid: () => null,
    stderrTail: () => "",
    terminate: () => transport.terminateSession().catch(() => undefined),
  };
}

/**
 * The deprecated 2024-11-05 HTTP+SSE transport, used as the SDK ships it. `requestInit.headers`
 * ride the stream GET and every POST, and `fetch` routes both, so a host's address guard sees the
 * whole connection; the auth hook's token rides them too. Neither `redirectPolicy` nor
 * `eventSourceInit` is set: the SDK's own defaults (an `endpoint` event from another origin is
 * refused, and so is a redirect to one) are the behaviour we want. There is no MCP session to end,
 * so the handle has no `terminate`.
 */
function sseHandle(config: Extract<McpTransportConfig, { kind: "sse" }>): TransportHandle {
  const transport = new SSEClientTransport(new URL(config.url), urlOptions(config));
  return { transport, pid: () => null, stderrTail: () => "" };
}

/** Injectable seam: unit tests return an in-memory transport. */
export const _mcpTransportDeps = {
  create: (config: McpTransportConfig): TransportHandle =>
    config.kind === "stdio" ? stdioHandle(config) : config.kind === "sse" ? sseHandle(config) : httpHandle(config),
};
