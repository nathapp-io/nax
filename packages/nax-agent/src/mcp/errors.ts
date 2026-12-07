/** Errors of the shared MCP layer (S5-5 spec §3.1, plan M-42). */
import { NaxError } from "#src/infra/nax-error";

export class McpConnectError extends NaxError {
  constructor(
    message: string,
    public readonly stderrTail?: string,
    context: Record<string, unknown> = {},
  ) {
    super(message, "MCP_CONNECT_FAILED", context);
    this.name = "McpConnectError";
  }
}

export class McpCallError extends NaxError {
  constructor(message: string, context: Record<string, unknown> = {}) {
    super(message, "MCP_CALL_FAILED", context);
    this.name = "McpCallError";
  }
}

/**
 * A server refused the connection because it needs a credential the host cannot supply on its own:
 * a person has to sign in. Its own code, and never wrapped by the connect layers, so a host can tell
 * "this server needs a sign-in" from "this server is down" — the two get different retry, cache and
 * reporting behaviour.
 */
export class McpAuthRequiredError extends NaxError {
  constructor(message: string, context: Record<string, unknown> = {}) {
    super(message, "MCP_AUTH_REQUIRED", context);
    this.name = "McpAuthRequiredError";
  }
}
