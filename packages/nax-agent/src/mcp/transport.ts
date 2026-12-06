/**
 * The SDK transport for one McpTransportConfig (S5-5 spec §3.1). The only file
 * besides connect.ts that imports the SDK. stdio: the env is an overlay on the
 * SDK's default environment (passing it explicitly keeps PATH if a later SDK
 * stops merging), and stderr is piped with a bounded tail kept for
 * connect-failure messages, never inherited (stdout may carry ACP frames).
 * http: streamable HTTP with the configured headers. sse: the deprecated HTTP+SSE transport, with
 * the same headers and the same injected fetch.
 */
import { SSEClientTransport, StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { McpTransportConfig } from "#src/mcp/types";

export const STDERR_TAIL_BYTES = 512;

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

function httpHandle(config: Extract<McpTransportConfig, { kind: "http" }>): TransportHandle {
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: { ...config.headers } },
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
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
 * whole connection. Neither `redirectPolicy` nor `eventSourceInit` is set: the SDK's own defaults
 * (an `endpoint` event from another origin is refused, and so is a redirect to one) are the
 * behaviour we want. There is no MCP session to end, so the handle has no `terminate`.
 */
function sseHandle(config: Extract<McpTransportConfig, { kind: "sse" }>): TransportHandle {
  const transport = new SSEClientTransport(new URL(config.url), {
    requestInit: { headers: { ...config.headers } },
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
  return { transport, pid: () => null, stderrTail: () => "" };
}

/** Injectable seam: unit tests return an in-memory transport. */
export const _mcpTransportDeps = {
  create: (config: McpTransportConfig): TransportHandle =>
    config.kind === "stdio" ? stdioHandle(config) : config.kind === "sse" ? sseHandle(config) : httpHandle(config),
};
