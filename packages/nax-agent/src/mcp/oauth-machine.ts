/** Issuer-pinned, in-memory machine credentials; the host owns secrets and any address guard. */
import { auth, ClientCredentialsProvider } from "@modelcontextprotocol/client";
import { McpAuthRequiredError } from "./errors.ts";
import { safeOAuthFetch } from "./oauth-guard.ts";

const MS_PER_SECOND = 1_000;

export interface McpClientCredentialsOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  /** The issuer pin: a different discovered issuer must never receive the secret. */
  readonly issuer: string;
  readonly scope?: string;
}

export interface McpMintedToken {
  readonly accessToken: string;
  readonly expiresAt?: Date;
}

/** Build the SDK provider without reading environment variables or persisting credentials. */
export function createMcpClientCredentialsProvider(opts: McpClientCredentialsOptions): ClientCredentialsProvider {
  if (opts.clientSecret === "") {
    throw new McpAuthRequiredError("needs sign-in: oauth client secret is empty", { stage: "mcp" });
  }
  return new ClientCredentialsProvider({
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    expectedIssuer: opts.issuer,
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
  });
}

/** Mint through guarded OAuth discovery and exchange, returning only the access token and expiry. */
export async function mintMcpClientCredentialsToken(
  input: McpClientCredentialsOptions & {
    readonly serverUrl: string;
    readonly fetch: typeof fetch;
    readonly signal?: AbortSignal;
    readonly now?: () => Date;
  },
): Promise<McpMintedToken> {
  // Outside the catch so an empty secret keeps the provider's specific validation message.
  const provider = createMcpClientCredentialsProvider(input);
  try {
    await auth(provider, {
      serverUrl: input.serverUrl,
      fetchFn: safeOAuthFetch(input.fetch, { signal: input.signal }),
    });
  } catch {
    // Deliberately no SDK cause: OAuth exchange errors can contain request credentials.
    throw refused();
  }
  const tokens = provider.tokens();
  if (tokens === undefined) throw refused();
  return {
    accessToken: tokens.access_token,
    ...(tokens.expires_in === undefined
      ? {}
      : { expiresAt: new Date((input.now?.() ?? new Date()).getTime() + tokens.expires_in * MS_PER_SECOND) }),
  };
}

function refused(): McpAuthRequiredError {
  return new McpAuthRequiredError("needs sign-in: client credentials were refused", { stage: "mcp" });
}
