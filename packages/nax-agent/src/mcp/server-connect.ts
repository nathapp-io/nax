/**
 * One MCP server connection in the server layer's vocabulary, adapted from the connection layer
 * (`connect.ts`). Moved from nax's `src/mcp/client.ts`.
 *
 * Adds, on top of the connection layer: the server-layer connection shape
 * (`serverId`/`workdir`/`pid`/`listTools`/`callTool` with `bytesPreTruncation`), a hard byte ceiling
 * on call results (the shared renderer may append a truncation notice past the cap), and the
 * `McpConnectError` wrap for connect failures.
 */
import { connectMcp } from "#src/mcp/connect";
import { McpAuthRequiredError, McpCallError, McpConnectError } from "#src/mcp/errors";
import type { McpServerConnection } from "#src/mcp/server-types";
import type { ConnectMcpOptions, McpAuthHook, McpTransportConfig } from "#src/mcp/types";

/**
 * A `deps.connect` stub written before resources existed has no resource verbs. Production
 * `connectMcp` always sets them, so this reason is reachable only through such a stub — and an
 * explicit failure beats silently reporting a server with no resources.
 */
const NO_RESOURCES = "the connection does not support resources";

/**
 * As `NO_RESOURCES`, for a stub written before prompts existed: production `connectMcp` always
 * sets both prompt verbs, so this reason is reachable only through such a stub.
 */
const NO_PROMPTS = "the connection does not support prompts";

function truncateToBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return out;
}

function transportConfig(args: {
  serverId: string;
  workdir: string;
  command?: string;
  url?: string;
  transport?: "http" | "sse";
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  auth?: McpAuthHook;
  args: readonly string[];
  env: Record<string, string>;
}): McpTransportConfig {
  if (args.url !== undefined) {
    const url = args.url;
    const headers = args.headers ?? {};
    const guarded = args.fetch === undefined ? {} : { fetch: args.fetch };
    // The hook is the url transports' credential; stdio has no HTTP request to put a token on.
    const auth = args.auth === undefined ? {} : { auth: args.auth };
    // Only what `transport` says: an absent value is streamable HTTP, exactly as before the key
    // existed, and nothing here tries one transport and falls back to the other.
    return args.transport === "sse"
      ? { kind: "sse", url, headers, ...guarded, ...auth }
      : { kind: "http", url, headers, ...guarded, ...auth };
  }
  if (args.command === undefined) {
    throw new McpConnectError(`MCP server "${args.serverId}" sets neither command nor url`, undefined, {
      stage: "tools",
    });
  }
  return { kind: "stdio", command: args.command, args: args.args, env: args.env, cwd: args.workdir };
}

/** The connection-layer connect a caller may swap (nax's tests fake the shared layer through it). */
export interface McpServerConnectDeps {
  readonly connect: typeof connectMcp;
}

const DEFAULT_DEPS: McpServerConnectDeps = { connect: connectMcp };

export async function connectMcpServer(
  args: {
    serverId: string;
    workdir: string;
    /** stdio form. A server sets exactly one of `command` and `url`. */
    command?: string;
    /** url form: the endpoint. `args` and `env` are ignored when set. */
    url?: string;
    /** A url server's wire protocol; absent (and `"http"`) is streamable HTTP. */
    transport?: "http" | "sse";
    headers?: Record<string, string>;
    args: readonly string[];
    env: Record<string, string>;
    connectTimeoutMs: number;
    signal?: AbortSignal;
    onSpawn?: (pid: number) => void;
    /** The MCP `clientInfo.name` this host announces. Default `"nax-agent"`. */
    clientName?: string;
    /** A url server only: every request (stream GET and POSTs) goes through it (see `McpTransportConfig`). */
    fetch?: typeof fetch;
    /**
     * A url server only: the host's own per-request credential. Ignored for a stdio server, which
     * has no HTTP request to carry a token.
     */
    auth?: McpAuthHook;
  },
  deps: McpServerConnectDeps = DEFAULT_DEPS,
): Promise<McpServerConnection> {
  const config = transportConfig(args);
  const opts: ConnectMcpOptions = {
    signal: args.signal ?? new AbortController().signal,
    onSpawn: args.onSpawn,
    timeoutMs: args.connectTimeoutMs,
    clientInfo: { name: args.clientName ?? "nax-agent", version: "1" },
  };
  const shared = await deps.connect(config, opts).catch((error: unknown) => {
    // "This server needs a sign-in" is the host's decision to make: wrapping it would bury the code
    // and the message behind MCP_CONNECT_FAILED, which reads as an ordinary outage.
    if (error instanceof McpAuthRequiredError) throw error;
    // #3122: hosts relay this message to readers on other machines, so the local directory is context, not text.
    throw new McpConnectError(`MCP server "${args.serverId}" failed to connect: ${String(error)}`, undefined, {
      stage: "tools",
      workdir: args.workdir,
      cause: error,
    });
  });
  return {
    ...(shared.instructions === undefined ? {} : { instructions: shared.instructions }),
    serverId: args.serverId,
    workdir: args.workdir,
    get pid() {
      return shared.pid;
    },
    // `McpToolInfo` is structurally identical to `McpToolDescriptor` (the same
    // `JSONSchema` re-export); the shared layer fetched every tools/list page at
    // connect.
    listTools() {
      return Promise.resolve(shared.tools);
    },
    resources: shared.resources === true,
    // The four verbs are forwarded, never re-implemented: this layer has no SDK. The signal is this
    // layer's own deadline, exactly as `callTool` above. Each is called with `shared` as the
    // receiver: a connection whose verbs read `this` (a class, not an object literal) must see its
    // own state, which a detached method call would not give it.
    listResources(opts) {
      const forward = shared.listResources;
      if (forward === undefined) return Promise.reject(new McpCallError(`MCP resource list failed: ${NO_RESOURCES}`));
      return forward.call(shared, { signal: AbortSignal.timeout(opts.timeoutMs), timeoutMs: opts.timeoutMs });
    },
    readResource(uri, opts) {
      const forward = shared.readResource;
      if (forward === undefined)
        return Promise.reject(new McpCallError(`MCP resource read ${uri} failed: ${NO_RESOURCES}`));
      return forward.call(shared, uri, { signal: AbortSignal.timeout(opts.timeoutMs), timeoutMs: opts.timeoutMs });
    },
    prompts: shared.prompts === true,
    listPrompts(opts) {
      const forward = shared.listPrompts;
      if (forward === undefined) return Promise.reject(new McpCallError(`MCP prompt list failed: ${NO_PROMPTS}`));
      return forward.call(shared, { signal: AbortSignal.timeout(opts.timeoutMs), timeoutMs: opts.timeoutMs });
    },
    getPrompt(name, args, opts) {
      const forward = shared.getPrompt;
      if (forward === undefined)
        return Promise.reject(new McpCallError(`MCP prompt get ${name} failed: ${NO_PROMPTS}`));
      return forward.call(shared, name, args, {
        signal: AbortSignal.timeout(opts.timeoutMs),
        timeoutMs: opts.timeoutMs,
      });
    },
    // The pool's only way to learn that the stdio process exited or the url transport
    // closed under it; the reason is the shared layer's own, passed through unredacted
    // for the pool to redact.
    onClose(listener) {
      return shared.onClose(listener);
    },
    async callTool(name, input, callOpts) {
      const result = await shared.call(name, input, {
        // SDK-level cancellation under the pool's own deadline race (pool.ts MEM-5).
        signal: AbortSignal.timeout(callOpts.timeoutMs),
        timeoutMs: callOpts.timeoutMs,
        maxBytes: callOpts.maxBytes,
      });
      return {
        content: truncateToBytes(result.text, callOpts.maxBytes),
        isError: result.isError,
        bytesPreTruncation: result.bytesBeforeCap,
      };
    },
    close: () => shared.close(),
  };
}
