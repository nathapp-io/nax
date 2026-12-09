/** Refresh a host-owned snapshot without an MCP connection or persistent storage. */
import { auth } from "@modelcontextprotocol/client";
import type { McpOAuthConfig } from "./config-types.ts";
import { McpAuthRequiredError } from "./errors.ts";
import { safeOAuthFetch } from "./oauth-guard.ts";
import { createMcpOAuthProvider } from "./oauth-provider.ts";
import type { McpOAuthEntry } from "./oauth-types.ts";

export interface McpOAuthRefreshInput {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly entry: McpOAuthEntry;
  readonly clientName: string;
  readonly signInHint?: string;
  /** The host supplies any address guards required by its deployment. */
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

function needsSignIn(input: McpOAuthRefreshInput): McpAuthRequiredError {
  return new McpAuthRequiredError(
    input.signInHint === undefined ? "needs sign-in" : `needs sign-in: ${input.signInHint}`,
    { stage: "mcp" },
  );
}

/** Validation precedes provider construction and every request. */
function validate(input: McpOAuthRefreshInput): void {
  if (input.oauth?.grant === "client_credentials") throw needsSignIn(input);
  if (input.entry.url !== input.serverUrl) throw needsSignIn(input);
  const refreshToken = input.entry.tokens?.refresh_token;
  if (typeof refreshToken !== "string" || refreshToken === "") throw needsSignIn(input);
}

/** A new entry with rotated tokens and savedAt; the input entry is never mutated. Hosts serialize refreshes. */
export async function refreshMcpOAuthSession(input: McpOAuthRefreshInput): Promise<McpOAuthEntry> {
  validate(input);
  let entry = structuredClone(input.entry);
  const provider = createMcpOAuthProvider({
    mode: "connect",
    serverUrl: input.serverUrl,
    oauth: input.oauth,
    clientName: input.clientName,
    signInHint: input.signInHint,
    now: input.now,
    store: {
      read: async () => entry,
      write: async (replacement) => {
        entry = replacement;
      },
    },
  });
  await provider.ready();
  try {
    await auth(provider, {
      serverUrl: input.serverUrl,
      fetchFn: safeOAuthFetch(input.fetch, { signal: input.signal }),
    });
    return entry;
  } catch (error) {
    if (error instanceof McpAuthRequiredError) throw error;
    // Deliberately no SDK cause: OAuth exchange errors can contain request credentials.
    throw needsSignIn(input);
  }
}
