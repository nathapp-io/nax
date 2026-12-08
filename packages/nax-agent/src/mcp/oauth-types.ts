import { NaxError } from "#src/infra/nax-error";

/** One server's stored sign-in; clientInformation and tokens are the SDK's stored shapes as JSON. */
export interface McpOAuthEntry {
  readonly url: string;
  readonly issuer?: string;
  readonly clientInformation?: Record<string, unknown>;
  readonly redirectUri?: string;
  readonly tokens?: Record<string, unknown>;
  readonly savedAt: string;
}

/** A host's store for ONE server, already bound to the server's id and url. */
export interface McpOAuthStore {
  /** The current entry, or undefined when none (or when the stored url differs: the host decides). */
  read(): Promise<McpOAuthEntry | undefined>;
  /** Replace the entry. */
  write(entry: McpOAuthEntry): Promise<void>;
}

/** What beginMcpOAuthSignIn hands the host until the callback; secret-grade (holds the PKCE verifier). */
export interface McpOAuthPendingSignIn {
  readonly serverUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly clientInformation?: Record<string, unknown>;
  /** The SDK's discovery state (authorization server url and metadata); the code exchange needs it. */
  readonly discoveryState: Record<string, unknown>;
}

/** A web sign-in that could not begin or finish. Safe to log: deliberately carries no SDK cause. */
export class McpOAuthSignInError extends NaxError {
  constructor(
    message: string,
    readonly reason: "state_mismatch" | "begin_failed" | "exchange_refused",
  ) {
    // An SDK exchange error can contain request credentials: never chain it here.
    super(message, "MCP_OAUTH_SIGN_IN_FAILED", { stage: "mcp", reason });
    this.name = "McpOAuthSignInError";
  }
}
