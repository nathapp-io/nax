/**
 * nax's store-backed MCP OAuth provider (US-007): the SDK `OAuthClientProvider` for one MCP
 * server, in one of two modes.
 *
 * `connect` is used inside a connection's `onUnauthorized`: it reads and writes the
 * `credentials-mcp.json` store (`./oauth-store`), so a session signed in by `nax mcp login`
 * survives the process, and it refuses anything that would start a sign-in — it cannot open a
 * browser, so a registration or an authorization redirect ends in `McpAuthRequiredError`.
 *
 * `login` is used by `nax mcp login`: everything it is told stays in memory until the login
 * succeeds, so a failed sign-in never leaves a half-written entry behind and a login always
 * runs the browser flow.
 *
 * `redirectUrl` and `clientMetadata` are synchronous getters, while the store is read
 * asynchronously. A provider therefore starts one store read at construction and exposes
 * {@link StoreOAuthProvider.ready}: **await it before handing the provider to the SDK**, or those
 * two will report the placeholder redirect URI even when the store holds one.
 *
 * The SDK types stay here: the agent's connection layer reaches this only through nax's own
 * auth hook, never through an SDK shape of its own.
 */

import { randomBytes } from "node:crypto";
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { McpAuthRequiredError } from "@nathapp/nax-agent/mcp";
import type { McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import { type McpOAuthEntry, readMcpOAuthEntry, writeMcpOAuthEntry } from "./oauth-store";

/** The client name nax registers with an authorization server. */
export const OAUTH_CLIENT_NAME = "nax";

/**
 * A connect-mode provider's placeholder redirect URI. It is advertised in `client_metadata`
 * and never navigated to: a connect refuses every interactive step.
 */
export const CONNECT_REDIRECT_URL = "http://127.0.0.1/callback";

/** Bytes behind the OAuth `state` value: 32, so the value is 43 base64url characters. */
const STATE_BYTES = 32;

/** What a connect-mode provider reports when the server needs a person to sign in. */
function needsSignIn(serverId: string): string {
  return `needs sign-in: run nax mcp login ${serverId}`;
}

/** A fresh OAuth `state` value: 32 random bytes, base64url. */
function newState(): string {
  return randomBytes(STATE_BYTES).toString("base64url");
}

/** Fields every mode needs: which server, its config, and what this provider is for. */
interface StoreOAuthProviderCommon {
  /** The `mcp.servers` key: the store keeps one entry per id. */
  readonly serverId: string;
  /** The server's config: its `url` binds the store's entry, its `oauth` block supplies the client id and scope. */
  readonly server: McpServerConfig;
}

/** A provider inside a connection's `onUnauthorized`: it may refresh a stored session, never sign in. */
export interface ConnectStoreOAuthProviderOptions extends StoreOAuthProviderCommon {
  readonly mode: "connect";
}

/** A provider for one `nax mcp login`: this login's redirect URI and where its authorization URL goes. */
export interface LoginStoreOAuthProviderOptions extends StoreOAuthProviderCommon {
  readonly mode: "login";
  /** This login's loopback callback: the client it registers is bound to it. */
  readonly redirectUri: string;
  /** Handed the authorization URL — the login opens the browser with it. */
  readonly onRedirect: (authorizationUrl: URL) => void | Promise<void>;
}

export type StoreOAuthProviderOptions = ConnectStoreOAuthProviderOptions | LoginStoreOAuthProviderOptions;

/**
 * The store holds the SDK's `StoredOAuthClientInformation` / `StoredOAuthTokens` as JSON. This
 * module stores and forwards them; it never interprets their fields, so the JSON record the
 * store hands back is the value the SDK wrote.
 */
function asRecord<T>(value: Record<string, unknown> | undefined): T | undefined {
  return value as T | undefined;
}

/** Stamped with the authorization server's `issuer` when the SDK resolved one and the value has none. */
function stampIssuer(
  client: StoredOAuthClientInformation | undefined,
  ctx: OAuthClientInformationContext | undefined,
): StoredOAuthClientInformation | undefined {
  if (client === undefined || ctx === undefined || client.issuer !== undefined) return client;
  return { ...client, issuer: ctx.issuer };
}

/** What a write replaces on the stored entry; every other field is carried forward. */
interface EntryPatch {
  readonly clientInformation?: StoredOAuthClientInformation;
  readonly tokens?: StoredOAuthTokens;
  readonly issuer?: string;
}

export class StoreOAuthProvider implements OAuthClientProvider {
  readonly #serverId: string;
  readonly #url: string;
  readonly #mode: StoreOAuthProviderOptions["mode"];
  readonly #oauth: McpServerConfig["oauth"];
  /** A login's own redirect URI; `undefined` in connect mode. */
  readonly #loginRedirectUri: string | undefined;
  /** Where a login sends its authorization URL; `undefined` in connect mode. */
  readonly #onRedirect: ((authorizationUrl: URL) => void | Promise<void>) | undefined;
  /** The entry the last store read returned: a connect-mode `redirectUrl` reads it synchronously. */
  #snapshot: McpOAuthEntry | undefined;
  /** The store read the constructor starts: `ready()` awaits it. */
  readonly #primed: Promise<void>;
  #tokensDropped = false;
  #clientDropped = false;
  /** A login's in-memory state: never the store's, so a login always runs the browser flow. */
  #savedTokens: StoredOAuthTokens | undefined;
  #savedClient: StoredOAuthClientInformation | undefined;
  #loginState: string | undefined;
  #verifier: string | undefined;
  #discovery: OAuthDiscoveryState | undefined;

  constructor(opts: StoreOAuthProviderOptions) {
    const { url } = opts.server;
    if (url === undefined) {
      throw new NaxError(
        `mcp server ${opts.serverId} has no url: an OAuth provider is only for a url server`,
        "MCP_OAUTH_NO_URL",
        {
          stage: "mcp",
          serverId: opts.serverId,
        },
      );
    }
    this.#serverId = opts.serverId;
    this.#url = url;
    this.#mode = opts.mode;
    this.#oauth = opts.server.oauth;
    this.#loginRedirectUri = opts.mode === "login" ? opts.redirectUri : undefined;
    this.#onRedirect = opts.mode === "login" ? opts.onRedirect : undefined;
    // Start the store read now and keep the promise. `redirectUrl` and `clientMetadata` are
    // synchronous getters the SDK inspects before any `await`, so a caller awaits `ready()` first.
    this.#primed = this.#prime();
  }

  /**
   * Resolves once this provider has read the store. Await it before handing the provider to the SDK:
   * `redirectUrl` and `clientMetadata` are synchronous, so without it they report the placeholder
   * even when the store holds a redirect URI. Idempotent, and never rejects.
   */
  async ready(): Promise<void> {
    await this.#primed;
  }

  get redirectUrl(): string {
    return this.#loginRedirectUri ?? this.#snapshot?.redirectUri ?? CONNECT_REDIRECT_URL;
  }

  get clientMetadata(): OAuthClientMetadata {
    const metadata: OAuthClientMetadata = {
      client_name: OAUTH_CLIENT_NAME,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const scope = this.#oauth?.scope;
    if (scope !== undefined) metadata.scope = scope;
    return metadata;
  }

  state(): string {
    // A login keeps its state: the callback's `state` parameter is checked against this value.
    if (this.#mode !== "login") return newState();
    this.#loginState ??= newState();
    return this.#loginState;
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    return stampIssuer(await this.#client(), ctx);
  }

  async saveClientInformation(info: StoredOAuthClientInformation): Promise<void> {
    if (this.#mode === "login") {
      this.#savedClient = info;
      return;
    }
    const current = await this.#client();
    if (current === undefined || current.client_id !== info.client_id) {
      // A registration: only a person at `nax mcp login` can do that, and a connect has no browser.
      throw new McpAuthRequiredError(needsSignIn(this.#serverId));
    }
    // The SDK stamping an issuer on the client this provider returned, not a registration: a
    // stored client keeps the stamp, a configured one has nothing in the store to update.
    if (this.#oauth?.clientId === undefined) await this.#write({ clientInformation: info });
  }

  async tokens(): Promise<StoredOAuthTokens | undefined> {
    if (this.#mode === "login") return this.#savedTokens;
    if (this.#tokensDropped) return undefined;
    const entry = await this.#entry();
    return asRecord<StoredOAuthTokens>(entry?.tokens);
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    if (this.#mode === "login") {
      this.#savedTokens = tokens;
      return;
    }
    await this.#write(ctx?.issuer === undefined ? { tokens } : { tokens, issuer: ctx.issuer });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (this.#onRedirect === undefined) throw new McpAuthRequiredError(needsSignIn(this.#serverId));
    await this.#onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.#verifier === undefined) {
      throw new NaxError(
        `mcp server ${this.#serverId}: no PKCE code verifier was saved for this flow`,
        "MCP_OAUTH_NO_VERIFIER",
        {
          stage: "mcp",
          serverId: this.#serverId,
        },
      );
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
    if (this.#mode === "login") {
      // A login owns its state: dropping it is all a re-run needs, so nothing is left behind.
      if (scope === "client" || scope === "all") this.#savedClient = undefined;
      if (scope === "tokens" || scope === "client" || scope === "all") this.#savedTokens = undefined;
      return;
    }
    // The SDK sends `client` for an `invalid_client` answer and then re-runs: the whole session
    // is dead, so the tokens go with the client. Nothing is deleted — a later login may still
    // want the store's client — the values are dropped for the rest of this provider's life.
    if (scope === "client" || scope === "all") this.#clientDropped = true;
    if (scope === "tokens" || scope === "client" || scope === "all") this.#tokensDropped = true;
  }

  /** The client this provider returns unstamped: a login's own, then a configured id, then the store's. */
  async #client(): Promise<StoredOAuthClientInformation | undefined> {
    // Dropped for this provider's life by `invalidateCredentials("client")`: the store still holds
    // the client, but this connection may not use it again.
    if (this.#clientDropped) return undefined;
    if (this.#savedClient !== undefined) return this.#savedClient;
    const configured = this.#configuredClient();
    if (configured !== undefined) return configured;
    const entry = await this.#entry();
    // A stored client is registered against one redirect URI: a login on another one registers again.
    if (this.#mode === "login" && entry?.redirectUri !== this.#loginRedirectUri) return undefined;
    return asRecord<StoredOAuthClientInformation>(entry?.clientInformation);
  }

  /** A client id the user configured — pre-registered, so nothing is registered or stored for it. */
  #configuredClient(): StoredOAuthClientInformation | undefined {
    const clientId = this.#oauth?.clientId;
    return clientId === undefined ? undefined : { client_id: clientId };
  }

  /** The store's entry for this server, read fresh every call, so another process's write is seen. */
  async #entry(): Promise<McpOAuthEntry | undefined> {
    const entry = await readMcpOAuthEntry(this.#serverId, this.#url);
    this.#snapshot = entry;
    return entry;
  }

  /** The one store read the constructor starts, as a promise `ready()` can await and that cannot reject. */
  #prime(): Promise<void> {
    return this.#entry().then(
      () => undefined,
      // A store that cannot be read already reads as empty, so there is nothing to act on here.
      () => undefined,
    );
  }

  /** Replace `patch` on the stored entry, carrying everything else forward; a read never deletes. */
  async #write(patch: EntryPatch): Promise<void> {
    const current = await readMcpOAuthEntry(this.#serverId, this.#url);
    const written: McpOAuthEntry = {
      ...(current ?? {}),
      url: this.#url,
      ...(patch.clientInformation === undefined ? {} : { clientInformation: { ...patch.clientInformation } }),
      ...(patch.tokens === undefined ? {} : { tokens: { ...patch.tokens } }),
      ...(patch.issuer === undefined ? {} : { issuer: patch.issuer }),
      savedAt: new Date().toISOString(),
    };
    await writeMcpOAuthEntry(this.#serverId, written);
    this.#snapshot = written;
  }
}

/** The SDK `OAuthClientProvider` for one MCP server, in `connect` or `login` mode. */
export function createStoreOAuthProvider(opts: StoreOAuthProviderOptions): StoreOAuthProvider {
  return new StoreOAuthProvider(opts);
}
