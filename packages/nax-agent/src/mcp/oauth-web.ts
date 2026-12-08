/** Host web sign-in: returns secret-grade pending state, never persists a session. */
import { auth } from "@modelcontextprotocol/client";
import { errorMessage } from "#src/infra/errors";
import type { McpOAuthConfig } from "./config-types.ts";
import { safeOAuthFetch } from "./oauth-guard.ts";
import { createMcpOAuthProvider, type McpOAuthProvider } from "./oauth-provider.ts";
import { type McpOAuthEntry, type McpOAuthPendingSignIn, McpOAuthSignInError } from "./oauth-types.ts";

export interface McpOAuthBeginInput {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly redirectUri: string;
  readonly clientName: string;
  /** The host's address-guarded fetch. */
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
  /** A current entry for this server; matching redirect URIs allow client reuse. */
  readonly entry?: McpOAuthEntry;
}

export interface McpOAuthBegun {
  readonly authorizationUrl: URL;
  readonly pending: McpOAuthPendingSignIn;
}

/** SDK seam, intentionally absent from the public MCP entry. */
export const _mcpOAuthWebDeps = { auth };

// biome-ignore lint/suspicious/noControlCharactersInRegex: remove C0/C1 controls from safe-to-display errors.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const REDACTED = "[redacted]";

/** Shared by web begin and finish: no terminal controls or request secrets in diagnostics. */
function printableReason(text: string, secrets: readonly (string | undefined)[] = []): string {
  const stripped = text.replace(CONTROL_CHARS, "");
  return secrets.reduce<string>(
    (carried, secret) => (secret === undefined || secret === "" ? carried : carried.split(secret).join(REDACTED)),
    stripped,
  );
}

function loginVerifier(provider: McpOAuthProvider): string | undefined {
  try {
    return provider.codeVerifier();
  } catch {
    // Discovery or registration may fail before the SDK saves a verifier.
    return undefined;
  }
}

/** Begin a browser flow; the host binds, expires, and stores the returned pending state. */
export async function beginMcpOAuthSignIn(input: McpOAuthBeginInput): Promise<McpOAuthBegun> {
  if (input.oauth?.grant === "client_credentials") {
    throw new McpOAuthSignInError("client_credentials cannot begin a browser sign-in", "begin_failed");
  }
  let authorizationUrl: URL | undefined;
  const entry = input.entry?.url === input.serverUrl ? input.entry : undefined;
  const provider = createMcpOAuthProvider({
    mode: "login",
    serverUrl: input.serverUrl,
    oauth: input.oauth,
    redirectUri: input.redirectUri,
    clientName: input.clientName,
    store: { read: async () => entry, write: async () => undefined },
    onRedirect: (url) => {
      authorizationUrl = url;
    },
  });
  try {
    await provider.ready();
    await _mcpOAuthWebDeps.auth(provider, {
      serverUrl: input.serverUrl,
      fetchFn: safeOAuthFetch(input.fetch, { signal: input.signal }),
      ...(input.oauth?.scope === undefined ? {} : { scope: input.oauth.scope }),
    });
    if (authorizationUrl === undefined) {
      throw new McpOAuthSignInError("the authorization server did not start a browser sign-in", "begin_failed");
    }
    return { authorizationUrl, pending: await pendingSignIn(input, provider) };
  } catch (error) {
    // Deliberately no SDK cause: it can contain OAuth request credentials.
    throw new McpOAuthSignInError(
      printableReason(`could not begin MCP OAuth sign-in: ${errorMessage(error)}`, [loginVerifier(provider)]),
      "begin_failed",
    );
  }
}

async function pendingSignIn(input: McpOAuthBeginInput, provider: McpOAuthProvider): Promise<McpOAuthPendingSignIn> {
  const client = await provider.clientInformation();
  return {
    serverUrl: input.serverUrl,
    redirectUri: input.redirectUri,
    state: provider.state(),
    codeVerifier: provider.codeVerifier(),
    ...(client === undefined ? {} : { clientInformation: { ...client } }),
    discoveryState: { ...(await provider.discoveryState()) },
  };
}
