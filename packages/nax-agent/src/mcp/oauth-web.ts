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

export interface McpOAuthFinishInput {
  readonly pending: McpOAuthPendingSignIn;
  readonly oauth?: McpOAuthConfig;
  readonly clientName: string;
  readonly callback: {
    readonly code?: string;
    readonly state?: string;
    readonly iss?: string;
    readonly error?: string;
  };
  /** The host's address-guarded fetch. */
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
  /** Clock for the returned entry's savedAt. */
  readonly now?: () => Date;
}

/** SDK seam, intentionally absent from the public MCP entry. */
export const _mcpOAuthWebDeps = { auth };

// biome-ignore lint/suspicious/noControlCharactersInRegex: remove C0/C1 controls from safe-to-display errors.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const REDACTED = "[redacted]";

/** Shared by web begin and finish: no terminal controls or request secrets in diagnostics. */
function printableReason(text: string, secrets: readonly (string | undefined)[] = []): string {
  // Match original secrets before removing controls that may be part of those values.
  const redacted = secrets.reduce<string>(
    (carried, secret) => (secret === undefined || secret === "" ? carried : carried.split(secret).join(REDACTED)),
    text,
  );
  // Stripping injected controls can reconstruct a secret that did not match the raw pass.
  return secrets.reduce<string>(
    (carried, secret) => {
      const normalized = secret?.replace(CONTROL_CHARS, "");
      return normalized === undefined || normalized === "" ? carried : carried.split(normalized).join(REDACTED);
    },
    redacted.replace(CONTROL_CHARS, ""),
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

/** Redeem a host-bound callback; the host alone persists the returned complete entry. */
export async function finishMcpOAuthSignIn(input: McpOAuthFinishInput): Promise<McpOAuthEntry> {
  const code = validateCallback(input);
  const { pending } = input;
  const provider = createMcpOAuthProvider({
    mode: "login",
    serverUrl: pending.serverUrl,
    oauth: input.oauth,
    redirectUri: pending.redirectUri,
    clientName: input.clientName,
    store: { read: async () => undefined, write: async () => undefined },
    resume: pending,
    onRedirect: () => {
      throw new McpOAuthSignInError("the code exchange unexpectedly requested a redirect", "exchange_refused");
    },
  });
  try {
    await provider.ready();
    await _mcpOAuthWebDeps.auth(provider, {
      serverUrl: pending.serverUrl,
      authorizationCode: code,
      iss: input.callback.iss,
      fetchFn: safeOAuthFetch(input.fetch, { signal: input.signal }),
    });
    return await finishedEntry(input, provider);
  } catch (error) {
    // Deliberately no SDK cause: it can contain OAuth request credentials.
    throw new McpOAuthSignInError(
      printableReason(`could not finish MCP OAuth sign-in: ${errorMessage(error)}`, [code, pending.codeVerifier]),
      "exchange_refused",
    );
  }
}

/** Validation order is significant: no callback refusal may trigger a network request. */
function validateCallback(input: McpOAuthFinishInput): string {
  if (input.oauth?.grant === "client_credentials") {
    throw new McpOAuthSignInError("client_credentials cannot finish a browser sign-in", "exchange_refused");
  }
  if (input.callback.state !== input.pending.state) {
    throw new McpOAuthSignInError("the callback state does not match this sign-in", "state_mismatch");
  }
  if (input.callback.error) {
    throw new McpOAuthSignInError(
      printableReason(`the authorization server refused sign-in: ${input.callback.error}`, [
        input.callback.code,
        input.pending.codeVerifier,
      ]),
      "exchange_refused",
    );
  }
  if (!input.callback.code) {
    throw new McpOAuthSignInError("the callback supplied no authorization code", "exchange_refused");
  }
  return input.callback.code;
}

async function finishedEntry(input: McpOAuthFinishInput, provider: McpOAuthProvider): Promise<McpOAuthEntry> {
  const tokens = await provider.tokens();
  if (tokens === undefined) {
    throw new McpOAuthSignInError("the authorization server issued no tokens", "exchange_refused");
  }
  const clientInformation = await provider.clientInformation();
  const discovery = await provider.discoveryState();
  const issuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
  return {
    url: input.pending.serverUrl,
    redirectUri: input.pending.redirectUri,
    tokens: { ...tokens },
    ...(clientInformation === undefined ? {} : { clientInformation: { ...clientInformation } }),
    ...(issuer === undefined ? {} : { issuer }),
    savedAt: (input.now?.() ?? new Date()).toISOString(),
  };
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
