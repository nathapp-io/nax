/** Host-store OAuth provider. No filesystem, environment, or interactive sign-in dependencies. */
import { randomBytes } from "node:crypto";
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { NaxError } from "#src/infra/nax-error";
import type { McpOAuthConfig } from "./config-types.ts";
import { McpAuthRequiredError } from "./errors.ts";
import type { McpOAuthEntry, McpOAuthPendingSignIn, McpOAuthStore } from "./oauth-types.ts";

interface McpOAuthProviderCommon {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  /** A host store already bound to this server's identity and URL. */
  readonly store: McpOAuthStore;
  readonly clientName: string;
  /** Appended to "needs sign-in" when an interactive step is refused. */
  readonly signInHint?: string;
  /** Advertised only; connect mode never navigates to this URI. */
  readonly placeholderRedirectUrl?: string;
  /** Clock for every store write's savedAt field. */
  readonly now?: () => Date;
}

/** Connect refreshes a stored session; login holds one browser flow in memory until the host commits it. */
export type McpOAuthProviderOptions =
  | (McpOAuthProviderCommon & { readonly mode: "connect" })
  | (McpOAuthProviderCommon & {
      readonly mode: "login";
      readonly redirectUri: string;
      readonly onRedirect: (authorizationUrl: URL) => void | Promise<void>;
      /** Restore the first request's flow when handling a web callback. */
      readonly resume?: McpOAuthPendingSignIn;
    });

const DEFAULT_REDIRECT_URL = "http://127.0.0.1/callback";
const STATE_BYTES = 32;

/** The store's JSON is opaque to the provider: the SDK owns the stored shapes. */
function asRecord<T>(value: Record<string, unknown> | undefined): T | undefined {
  return value as T | undefined;
}

function stampIssuer(
  client: StoredOAuthClientInformation | undefined,
  ctx: OAuthClientInformationContext | undefined,
): StoredOAuthClientInformation | undefined {
  if (client === undefined || ctx === undefined || client.issuer !== undefined) return client;
  return { ...client, issuer: ctx.issuer };
}

interface EntryPatch {
  readonly clientInformation?: StoredOAuthClientInformation;
  readonly tokens?: StoredOAuthTokens;
  readonly issuer?: string;
}

/**
 * The SDK provider for a host's stored MCP session. Await ready() before passing it to the SDK:
 * redirectUrl and clientMetadata are synchronous and depend on the initial store read.
 */
export class McpOAuthProvider implements OAuthClientProvider {
  readonly #opts: McpOAuthProviderOptions;
  readonly #primed: Promise<void>;
  #writeTail: Promise<void> = Promise.resolve();
  #snapshot: McpOAuthEntry | undefined;
  #tokensDropped = false;
  #clientDropped = false;
  #savedTokens: StoredOAuthTokens | undefined;
  #savedClient: StoredOAuthClientInformation | undefined;
  #loginState: string | undefined;
  #verifier: string | undefined;
  #discovery: OAuthDiscoveryState | undefined;

  constructor(opts: McpOAuthProviderOptions) {
    this.#opts = opts;
    if (opts.mode === "login" && opts.resume !== undefined) {
      this.#loginState = opts.resume.state;
      this.#verifier = opts.resume.codeVerifier;
      this.#discovery = asRecord<OAuthDiscoveryState>(opts.resume.discoveryState);
    }
    this.#primed = this.#entry().then(
      () => undefined,
      // Priming is best effort, as in the original provider. Explicit reads still propagate failures.
      () => undefined,
    );
  }

  /** Idempotent, never rejects. Primes the synchronous redirect and metadata getters. */
  async ready(): Promise<void> {
    await this.#primed;
  }

  get redirectUrl(): string {
    if (this.#opts.mode === "login") return this.#opts.redirectUri;
    return this.#snapshot?.redirectUri ?? this.#opts.placeholderRedirectUrl ?? DEFAULT_REDIRECT_URL;
  }

  get clientMetadata(): OAuthClientMetadata {
    const metadata: OAuthClientMetadata = {
      client_name: this.#opts.clientName,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    if (this.#opts.oauth?.scope !== undefined) metadata.scope = this.#opts.oauth.scope;
    return metadata;
  }

  state(): string {
    if (this.#opts.mode !== "login") return randomBytes(STATE_BYTES).toString("base64url");
    this.#loginState ??= randomBytes(STATE_BYTES).toString("base64url");
    return this.#loginState;
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    return stampIssuer(await this.#client(), ctx);
  }

  async saveClientInformation(info: StoredOAuthClientInformation): Promise<void> {
    if (this.#opts.mode === "login") {
      this.#savedClient = info;
      return;
    }
    // Configured clients are not persisted; stored clients are checked against the queued merge base.
    if (this.#opts.oauth?.clientId !== undefined) {
      if (this.#clientDropped || this.#opts.oauth.clientId !== info.client_id) {
        throw new McpAuthRequiredError(this.#needsSignIn());
      }
      return;
    }
    await this.#write({ clientInformation: info });
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    if (this.#opts.mode === "login") return this.#savedTokens;
    if (this.#tokensDropped) return undefined;
    const entry = await this.#entry();
    const tokens = asRecord<StoredOAuthTokens>(entry?.tokens);
    if (tokens === undefined || entry?.issuer === undefined) return tokens;
    if (
      (tokens.issuer !== undefined && tokens.issuer !== entry.issuer) ||
      (ctx !== undefined && ctx.issuer !== entry.issuer)
    ) {
      throw new McpAuthRequiredError(this.#needsSignIn());
    }
    // Preserve plain reads; bind SDK auth lookups to the recorded issuer, never discovery's new issuer.
    return ctx === undefined ? tokens : { ...tokens, issuer: entry.issuer };
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    if (this.#opts.mode === "login") {
      this.#savedTokens = tokens;
      return;
    }
    await this.#write(ctx?.issuer === undefined ? { tokens } : { tokens, issuer: ctx.issuer });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.#opts.mode !== "login") throw new McpAuthRequiredError(this.#needsSignIn());
    await this.#opts.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.#verifier === undefined) {
      throw new NaxError("no PKCE code verifier was saved for this flow", "MCP_OAUTH_NO_VERIFIER", { stage: "mcp" });
    }
    return this.#verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discovery = state;
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return this.#discovery;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "verifier") {
      this.#verifier = undefined;
      return;
    }
    if (scope === "discovery") {
      this.#discovery = undefined;
      return;
    }
    if (this.#opts.mode === "login") {
      // A login may retry with a resumed/configured/stored client; only its newly saved values are dropped.
      if (scope === "client" || scope === "all") this.#savedClient = undefined;
      if (scope === "tokens" || scope === "client" || scope === "all") this.#savedTokens = undefined;
      return;
    }
    // Invalidation is local for this provider's lifetime; the host's persisted session is never deleted.
    if (scope === "client" || scope === "all") this.#clientDropped = true;
    if (scope === "tokens" || scope === "client" || scope === "all") this.#tokensDropped = true;
  }

  #needsSignIn(): string {
    return this.#opts.signInHint === undefined ? "needs sign-in" : `needs sign-in: ${this.#opts.signInHint}`;
  }

  async #client(): Promise<StoredOAuthClientInformation | undefined> {
    if (this.#clientDropped) return undefined;
    if (this.#savedClient !== undefined) return this.#savedClient;
    if (this.#opts.mode === "login" && this.#opts.resume?.clientInformation !== undefined) {
      return asRecord<StoredOAuthClientInformation>(this.#opts.resume.clientInformation);
    }
    const clientId = this.#opts.oauth?.clientId;
    if (clientId !== undefined) return { client_id: clientId };
    const entry = await this.#entry();
    // Dynamic registrations are bound to one redirect URI, so another login must register again.
    if (this.#opts.mode === "login" && entry?.redirectUri !== this.#opts.redirectUri) return undefined;
    return asRecord<StoredOAuthClientInformation>(entry?.clientInformation);
  }

  /** Read fresh for async lookups, so another process's store updates are visible. */
  async #entry(): Promise<McpOAuthEntry | undefined> {
    const entry = await this.#opts.store.read();
    this.#snapshot = entry;
    return entry;
  }

  /** Serialize the entire read/merge/write so this provider cannot overwrite its own updates. */
  #write(patch: EntryPatch): Promise<void> {
    const write = this.#writeTail.then(() => this.#mergeWrite(patch));
    // The caller receives the original rejection; a failed save must not block later queued saves.
    this.#writeTail = write.catch(() => undefined);
    return write;
  }

  /** Merge only the supplied fields against a fresh entry, retaining all other host fields. */
  async #mergeWrite(patch: EntryPatch): Promise<void> {
    const current = await this.#opts.store.read();
    if (
      patch.clientInformation !== undefined &&
      (this.#clientDropped || current?.clientInformation?.client_id !== patch.clientInformation.client_id)
    ) {
      throw new McpAuthRequiredError(this.#needsSignIn());
    }
    const written: McpOAuthEntry = {
      ...(current ?? {}),
      url: this.#opts.serverUrl,
      ...(patch.clientInformation === undefined ? {} : { clientInformation: { ...patch.clientInformation } }),
      ...(patch.tokens === undefined ? {} : { tokens: { ...patch.tokens } }),
      ...(patch.issuer === undefined ? {} : { issuer: patch.issuer }),
      savedAt: (this.#opts.now?.() ?? new Date()).toISOString(),
    };
    await this.#opts.store.write(written);
    this.#snapshot = written;
  }
}

/** Create the SDK OAuth provider over the host's server-bound store. */
export function createMcpOAuthProvider(opts: McpOAuthProviderOptions): McpOAuthProvider {
  return new McpOAuthProvider(opts);
}
