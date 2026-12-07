/**
 * nax's store-backed MCP OAuth provider (US-007).
 *
 * Every test points `NAX_GLOBAL_CONFIG_DIR` at a fresh temp directory, so nothing here
 * can read or write the developer's real `~/.nax`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { McpAuthRequiredError } from "@nathapp/nax-agent/mcp";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import type { McpServerConfig } from "@/config";
import { createStoreOAuthProvider, type McpOAuthEntry, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp";

let globalDir: string;
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  globalDir = makeTempDir("nax-mcp-oauth-provider-");
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
});

afterEach(() => {
  cleanupTempDir(globalDir);
  if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
});

const SERVER_ID = "s";
const MCP_URL = "https://x.test/mcp";
const ISSUER = "https://as.test";
const STORED_REDIRECT = "http://127.0.0.1:33418/callback";
const LOGIN_REDIRECT = "http://127.0.0.1:44567/callback";
const TOKENS = { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" };
const STORED_CLIENT = { client_id: "c-1", redirect_uris: [STORED_REDIRECT] };

/** The configured server, with the fields this story reads defaulted. */
function server(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    url: MCP_URL,
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: 1000,
    enabled: true,
    ...overrides,
  };
}

/** The entry and stored sign-in these tests start from. */
function storedEntry(overrides: Partial<McpOAuthEntry> = {}): McpOAuthEntry {
  return {
    url: MCP_URL,
    issuer: ISSUER,
    clientInformation: STORED_CLIENT,
    redirectUri: STORED_REDIRECT,
    tokens: TOKENS,
    savedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function connect(overrides: Partial<McpServerConfig> = {}) {
  return createStoreOAuthProvider({ serverId: SERVER_ID, server: server(overrides), mode: "connect" });
}

function login(opts: { redirectUri?: string; onRedirect?: (url: URL) => void } = {}) {
  return createStoreOAuthProvider({
    serverId: SERVER_ID,
    server: server(),
    mode: "login",
    redirectUri: opts.redirectUri ?? LOGIN_REDIRECT,
    onRedirect: opts.onRedirect ?? (() => {}),
  });
}

/** The error `run` settles with, so a sync throw and a rejection are asserted alike. */
async function rejectionOf(run: () => unknown): Promise<Error> {
  const outcome = await Promise.resolve()
    .then(() => run())
    .then(
      () => undefined,
      (err: unknown) => err,
    );
  if (!(outcome instanceof Error)) throw new Error("expected the call to fail");
  return outcome;
}

describe("connect mode: the stored session", () => {
  test("AC-1: returns the stored tokens from tokens()", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    expect(await connect().tokens()).toEqual(TOKENS);
  });

  test("AC-2: after invalidateCredentials(tokens), tokens() is undefined", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.invalidateCredentials("tokens");

    expect(await provider.tokens()).toBeUndefined();
  });

  test("AC-3: that invalidation leaves the store's entry in place", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.invalidateCredentials("tokens");

    expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toEqual(storedEntry());
  });

  test("tokens() re-reads the store, so another process's write is picked up", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ tokens: { access_token: "at-2", token_type: "Bearer" } }));

    expect(await provider.tokens()).toEqual({ access_token: "at-2", token_type: "Bearer" });
  });

  test("AC-4: redirectToAuthorization throws the needs-sign-in error", async () => {
    const error = await rejectionOf(() => connect().redirectToAuthorization(new URL("https://as.test/authorize")));

    expect(error).toBeInstanceOf(McpAuthRequiredError);
    expect(error.message).toBe("needs sign-in: run nax mcp login s");
  });
});

describe("connect mode: client registration", () => {
  test("AC-5: saveClientInformation throws when it would register a new client", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ clientInformation: undefined }));
    const provider = connect();

    const info = { client_id: "dyn-9", redirect_uris: [STORED_REDIRECT] };
    const error = await rejectionOf(() => provider.saveClientInformation(info));

    expect(error).toBeInstanceOf(McpAuthRequiredError);
  });

  test("AC-6: that refused registration leaves the store unchanged", async () => {
    const seeded = storedEntry({ clientInformation: undefined });
    await writeMcpOAuthEntry(SERVER_ID, seeded);
    const provider = connect();

    const info = { client_id: "dyn-9", redirect_uris: [STORED_REDIRECT] };
    await rejectionOf(() => provider.saveClientInformation(info));

    expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toEqual(seeded);
  });

  test("AC-9: returns the configured client id from clientInformation()", async () => {
    const provider = connect({ oauth: { grant: "authorization_code", clientId: "pre-1" } });

    expect(await provider.clientInformation()).toEqual({ client_id: "pre-1" });
  });

  test("AC-15: clientInformation(issuer) stamps the configured client", async () => {
    const provider = connect({ oauth: { grant: "authorization_code", clientId: "pre-1" } });

    expect(await provider.clientInformation({ issuer: ISSUER })).toEqual({ client_id: "pre-1", issuer: ISSUER });
  });

  test("clientInformation() falls back to the stored client", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    expect(await connect().clientInformation()).toEqual(STORED_CLIENT);
  });

  test("an already-stamped client keeps its own issuer", async () => {
    const client = { ...STORED_CLIENT, issuer: "https://other.test" };
    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ clientInformation: client }));

    expect(await connect().clientInformation({ issuer: ISSUER })).toEqual(client);
  });

  test("AC-16: accepts the SDK's issuer stamp on the stored client and keeps it", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.saveClientInformation({ client_id: "c-1", issuer: ISSUER });

    expect((await readMcpOAuthEntry(SERVER_ID, MCP_URL))?.clientInformation).toEqual({
      client_id: "c-1",
      issuer: ISSUER,
    });
  });

  test("the stamp is kept beside the stored tokens, not over them", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.saveClientInformation({ client_id: "c-1", issuer: ISSUER });

    const stored = await readMcpOAuthEntry(SERVER_ID, MCP_URL);
    expect(stored?.tokens).toEqual(TOKENS);
    expect(stored?.redirectUri).toBe(STORED_REDIRECT);
  });

  test("the stamp on a configured client writes nothing", async () => {
    const seeded = storedEntry({ clientInformation: undefined });
    await writeMcpOAuthEntry(SERVER_ID, seeded);
    const provider = connect({ oauth: { grant: "authorization_code", clientId: "pre-1" } });

    await provider.saveClientInformation({ client_id: "pre-1", issuer: ISSUER });

    expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toEqual(seeded);
  });

  test("AC-17: after invalidateCredentials(client), clientInformation() is undefined", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.invalidateCredentials("client");

    expect(await provider.clientInformation()).toBeUndefined();
  });

  test("AC-18: after invalidateCredentials(client), tokens() is undefined", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.invalidateCredentials("client");

    expect(await provider.tokens()).toBeUndefined();
  });

  test("after invalidateCredentials(client), registering a client is refused", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();
    await provider.invalidateCredentials("client");

    const info = { client_id: "c-1", issuer: ISSUER };
    const error = await rejectionOf(() => provider.saveClientInformation(info));

    expect(error).toBeInstanceOf(McpAuthRequiredError);
  });

  test("invalidateCredentials(all) drops both, and the store keeps its entry", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.invalidateCredentials("all");

    expect(await provider.clientInformation()).toBeUndefined();
    expect(await provider.tokens()).toBeUndefined();
    expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toEqual(storedEntry());
  });
});

describe("connect mode: what it advertises and what it saves", () => {
  test("AC-7: saveTokens writes the tokens and the issuer from ctx", async () => {
    const tokens = { access_token: "at-9", refresh_token: "rt-9", token_type: "Bearer" };

    await connect().saveTokens(tokens, { issuer: ISSUER });

    const stored = await readMcpOAuthEntry(SERVER_ID, MCP_URL);
    expect(stored?.tokens).toEqual(tokens);
    expect(stored?.issuer).toBe(ISSUER);
  });

  test("saveTokens keeps the stored client and redirect URI", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    await connect().saveTokens({ access_token: "at-9", token_type: "Bearer" }, { issuer: ISSUER });

    const stored = await readMcpOAuthEntry(SERVER_ID, MCP_URL);
    expect(stored?.clientInformation).toEqual(STORED_CLIENT);
    expect(stored?.redirectUri).toBe(STORED_REDIRECT);
    expect(stored?.issuer).toBe(ISSUER);
  });

  test("saveTokens without a ctx keeps the issuer already stored", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    await connect().saveTokens({ access_token: "at-9", token_type: "Bearer" });

    expect((await readMcpOAuthEntry(SERVER_ID, MCP_URL))?.issuer).toBe(ISSUER);
  });

  test("AC-8: with no stored redirectUri, redirectUrl is the loopback placeholder", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ redirectUri: undefined }));

    expect(connect().redirectUrl).toBe("http://127.0.0.1/callback");
  });

  test("redirectUrl is the stored redirectUri once the provider has read the store", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.tokens();

    expect(provider.redirectUrl).toBe(STORED_REDIRECT);
  });

  test("F1: redirectUrl is the stored redirectUri as soon as the provider is ready", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = connect();

    await provider.ready();

    expect(provider.redirectUrl).toBe(STORED_REDIRECT);
    expect(provider.clientMetadata.redirect_uris).toEqual([STORED_REDIRECT]);
  });

  test("F1: ready() resolves for a provider with no entry at all", async () => {
    const provider = connect();

    await provider.ready();

    expect(provider.redirectUrl).toBe("http://127.0.0.1/callback");
  });

  test("F1: a login's ready() resolves without changing its redirect URI", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = login();

    await provider.ready();

    expect(provider.redirectUrl).toBe(LOGIN_REDIRECT);
  });

  test("clientMetadata announces nax and no client secret", () => {
    const metadata = connect().clientMetadata;

    expect(metadata.client_name).toBe("nax");
    expect(metadata.redirect_uris).toEqual(["http://127.0.0.1/callback"]);
    expect(metadata.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.response_types).toEqual(["code"]);
    expect(metadata.token_endpoint_auth_method).toBe("none");
    expect(metadata.scope).toBeUndefined();
  });

  test("clientMetadata carries the configured scope", () => {
    const metadata = connect({ oauth: { grant: "authorization_code", scope: "read write" } }).clientMetadata;

    expect(metadata.scope).toBe("read write");
  });

  test("state() is a fresh value per call, and the verifier round-trips", () => {
    const provider = connect();

    expect(provider.state()).not.toBe(provider.state());
    provider.saveCodeVerifier("verifier-1");
    expect(provider.codeVerifier()).toBe("verifier-1");
  });

  test("codeVerifier() refuses when this flow saved none", () => {
    expect(() => connect().codeVerifier()).toThrow(/no PKCE code verifier/);
  });

  test("invalidateCredentials(verifier) drops the saved verifier", async () => {
    const provider = connect();
    provider.saveCodeVerifier("verifier-1");

    await provider.invalidateCredentials("verifier");

    expect(() => provider.codeVerifier()).toThrow(/no PKCE code verifier/);
  });

  test("discovery state round-trips, and invalidateCredentials(discovery) drops it", async () => {
    const provider = connect();
    const discovery = {
      authorizationServerUrl: ISSUER,
      resourceMetadataUrl: `${MCP_URL}/.well-known/oauth-protected-resource`,
    };
    provider.saveDiscoveryState(discovery);

    expect(await provider.discoveryState()).toEqual(discovery);

    await provider.invalidateCredentials("discovery");

    expect(await provider.discoveryState()).toBeUndefined();
  });

  test("a provider for a server with no url is refused", () => {
    const commandServer = server({ url: undefined, command: "x" });

    expect(() => createStoreOAuthProvider({ serverId: SERVER_ID, server: commandServer, mode: "connect" })).toThrow(
      /has no url/,
    );
  });
});

describe("login mode: nothing is read or written until the login succeeds", () => {
  test("AC-10: tokens() is undefined even when the store holds tokens", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    expect(await login().tokens()).toBeUndefined();
  });

  test("AC-11: clientInformation() is undefined when the stored redirectUri differs", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());

    expect(await login({ redirectUri: LOGIN_REDIRECT }).clientInformation()).toBeUndefined();
  });

  test("clientInformation() returns the stored client when the redirectUri matches", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ redirectUri: LOGIN_REDIRECT }));

    expect(await login().clientInformation()).toEqual(STORED_CLIENT);
  });

  test("clientInformation() prefers the configured client id over the stored one", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry({ redirectUri: LOGIN_REDIRECT }));
    const provider = createStoreOAuthProvider({
      serverId: SERVER_ID,
      server: server({ oauth: { grant: "authorization_code", clientId: "pre-1" } }),
      mode: "login",
      redirectUri: LOGIN_REDIRECT,
      onRedirect: () => {},
    });

    expect(await provider.clientInformation()).toEqual({ client_id: "pre-1" });
  });

  test("AC-12: saveTokens and saveClientInformation leave the store unchanged", async () => {
    const seeded = storedEntry({ redirectUri: LOGIN_REDIRECT });
    await writeMcpOAuthEntry(SERVER_ID, seeded);
    const provider = login();

    await provider.saveTokens({ access_token: "at-9", token_type: "Bearer" }, { issuer: ISSUER });
    await provider.saveClientInformation({ client_id: "dyn-9" });

    expect(await readMcpOAuthEntry(SERVER_ID, MCP_URL)).toEqual(seeded);
  });

  test("AC-19: clientInformation() returns the client this login saved", async () => {
    await writeMcpOAuthEntry(SERVER_ID, storedEntry());
    const provider = login();

    await provider.saveClientInformation({ client_id: "dyn-7", redirect_uris: [LOGIN_REDIRECT] });

    expect(await provider.clientInformation()).toEqual({ client_id: "dyn-7", redirect_uris: [LOGIN_REDIRECT] });
  });

  test("the tokens saved during a login are what tokens() then returns", async () => {
    const provider = login();
    const tokens = { access_token: "at-9", token_type: "Bearer" };

    await provider.saveTokens(tokens, { issuer: ISSUER });

    expect(await provider.tokens()).toEqual(tokens);
  });

  test("AC-13: discoveryState() returns what saveDiscoveryState() kept", async () => {
    const discovery = {
      authorizationServerUrl: ISSUER,
      resourceMetadataUrl: `${MCP_URL}/.well-known/oauth-protected-resource`,
    };
    const provider = login();

    provider.saveDiscoveryState(discovery);

    expect(await provider.discoveryState()).toEqual(discovery);
  });

  test("AC-14: redirectToAuthorization calls the login's onRedirect", async () => {
    const seen: string[] = [];
    const provider = login({ onRedirect: (url) => seen.push(String(url)) });

    await provider.redirectToAuthorization(new URL("https://as.test/authorize?x=1"));

    expect(seen).toEqual(["https://as.test/authorize?x=1"]);
  });

  test("redirectUrl is this login's redirect URI", () => {
    expect(login().redirectUrl).toBe(LOGIN_REDIRECT);
  });

  test("clientMetadata advertises this login's redirect URI", () => {
    expect(login().clientMetadata.redirect_uris).toEqual([LOGIN_REDIRECT]);
  });

  test("state() is a 32-byte base64url value kept for the callback check", () => {
    const provider = login();

    const state = provider.state();

    expect(state).toBe(provider.state());
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("invalidateCredentials(tokens) drops the in-memory tokens", async () => {
    const provider = login();
    await provider.saveTokens({ access_token: "at-9", token_type: "Bearer" });

    await provider.invalidateCredentials("tokens");

    expect(await provider.tokens()).toBeUndefined();
  });

  test("invalidateCredentials(client) drops the in-memory client", async () => {
    const provider = login();
    await provider.saveClientInformation({ client_id: "dyn-7" });

    await provider.invalidateCredentials("client");

    expect(await provider.clientInformation()).toBeUndefined();
  });
});
