import { describe, expect, mock, test } from "bun:test";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import * as mcp from "@nathapp/nax-agent/mcp";
import { NaxError } from "#src/infra/nax-error";

const URL_MCP = "https://mcp.test/mcp";
const REDIRECT = "https://host.test/callback";
const ISSUER = "https://issuer.test";
const TOKENS = { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" };
const CLIENT = { client_id: "stored-1" };
const ENTRY: mcp.McpOAuthEntry = {
  url: URL_MCP,
  clientInformation: CLIENT,
  tokens: TOKENS,
  redirectUri: REDIRECT,
  issuer: ISSUER,
  savedAt: "2026-01-01T00:00:00.000Z",
};

function setup(
  overrides: Partial<Extract<mcp.McpOAuthProviderOptions, { mode: "connect" }>> = {},
  initial: mcp.McpOAuthEntry | undefined = ENTRY,
) {
  let entry: mcp.McpOAuthEntry | undefined = initial;
  const read = mock(async () => entry);
  const write = mock(async (value: mcp.McpOAuthEntry) => {
    entry = value;
  });
  const provider = mcp.createMcpOAuthProvider({
    mode: "connect",
    serverUrl: URL_MCP,
    clientName: "koda",
    store: { read, write },
    ...overrides,
  });
  return {
    provider,
    read,
    write,
    setEntry(value: mcp.McpOAuthEntry | undefined) {
      entry = value;
    },
  };
}

async function saved() {
  const fixture = setup(
    { now: () => new Date("2026-06-02T03:04:05.000Z") },
    {
      ...ENTRY,
      url: "https://old.test/mcp",
      tokens: { access_token: "old", token_type: "Bearer" },
    },
  );
  await fixture.provider.saveTokens(TOKENS);
  return fixture;
}

describe("createMcpOAuthProvider connect mode", () => {
  test("AC-1: factory returns the public class with the host client name", () => {
    const { provider } = setup();
    expect(provider).toBeInstanceOf(mcp.McpOAuthProvider);
    const sdk: OAuthClientProvider = provider;
    expect(sdk.clientMetadata.client_name).toBe("koda");
  });
  test("AC-2: tokens returns the store's tokens", async () => {
    expect(await setup().provider.tokens()).toEqual(TOKENS);
  });
  test("plain stored tokens inherit only the entry's issuer without mutating the store", async () => {
    const { provider } = setup();
    expect(await provider.tokens({ issuer: ISSUER })).toEqual({ ...TOKENS, issuer: ISSUER });
    expect(ENTRY.tokens).toEqual(TOKENS);
  });
  test("inconsistent token and entry issuer stamps are refused", async () => {
    const { provider } = setup({}, { ...ENTRY, tokens: { ...TOKENS, issuer: "https://other.test" } });
    await expect(provider.tokens()).rejects.toBeInstanceOf(mcp.McpAuthRequiredError);
  });
  test("AC-3: saveTokens writes exactly once", async () => {
    expect((await saved()).write).toHaveBeenCalledTimes(1);
  });
  test("AC-4: saveTokens writes the given tokens", async () => {
    expect((await saved()).write.mock.calls[0]?.[0].tokens).toEqual(TOKENS);
  });
  test("AC-5: saveTokens binds the written entry to serverUrl", async () => {
    expect((await saved()).write.mock.calls[0]?.[0].url).toBe(URL_MCP);
  });
  test("AC-6: saveTokens carries forward clientInformation", async () => {
    expect((await saved()).write.mock.calls[0]?.[0].clientInformation).toEqual(CLIENT);
  });
  test("AC-7: saveTokens uses the injected clock's ISO date", async () => {
    expect((await saved()).write.mock.calls[0]?.[0].savedAt).toBe("2026-06-02T03:04:05.000Z");
  });
  test("AC-8: registration refusal includes the host hint", async () => {
    const { provider, write } = setup({ signInHint: "run x" });
    await expect(provider.saveClientInformation({ client_id: "other" })).rejects.toBeInstanceOf(
      mcp.McpAuthRequiredError,
    );
    await expect(provider.saveClientInformation({ client_id: "other" })).rejects.toMatchObject({
      message: "needs sign-in: run x",
    });
    expect(write).not.toHaveBeenCalled();
  });
  test("AC-9: registration refusal without a hint says only needs sign-in", async () => {
    await expect(setup().provider.saveClientInformation({ client_id: "other" })).rejects.toMatchObject({
      message: "needs sign-in",
      code: "MCP_AUTH_REQUIRED",
    });
  });
  test("AC-10: redirect refuses with McpAuthRequiredError and the host hint", async () => {
    const { provider } = setup({ signInHint: "run x" });
    await expect(provider.redirectToAuthorization(new URL(ISSUER))).rejects.toBeInstanceOf(mcp.McpAuthRequiredError);
    await expect(provider.redirectToAuthorization(new URL(ISSUER))).rejects.toThrow("needs sign-in: run x");
  });
  test("AC-11: ready primes the synchronous redirect URI", async () => {
    const { provider, read } = setup();
    await provider.ready();
    await provider.ready();
    expect(read).toHaveBeenCalledTimes(1);
    expect(provider.redirectUrl).toBe(REDIRECT);
    expect(provider.clientMetadata.redirect_uris).toEqual([REDIRECT]);
  });
  test("AC-12: missing stored redirect uses the host placeholder", async () => {
    const { provider } = setup(
      { placeholderRedirectUrl: "https://host.test/unused" },
      { ...ENTRY, redirectUri: undefined },
    );
    await provider.ready();
    expect(provider.redirectUrl).toBe("https://host.test/unused");
  });
  test("AC-13: missing redirect and placeholder uses the default", async () => {
    const { provider } = setup({}, { ...ENTRY, redirectUri: undefined });
    await provider.ready();
    expect(provider.redirectUrl).toBe("http://127.0.0.1/callback");
  });
  test("AC-14: state is fresh random base64url on every call", () => {
    const { provider } = setup();
    const first = provider.state();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(provider.state()).not.toBe(first);
  });
  test("AC-15: configured client takes precedence over the stored client", async () => {
    const { provider } = setup({ oauth: { grant: "authorization_code", clientId: "cfg-1" } });
    expect(await provider.clientInformation()).toEqual({ client_id: "cfg-1" });
  });
  test("AC-16: configured client does not re-read after ready", async () => {
    const { provider, read } = setup({ oauth: { grant: "authorization_code", clientId: "cfg-1" } });
    await provider.ready();
    read.mockClear();
    expect(await provider.clientInformation()).toEqual({ client_id: "cfg-1" });
    expect(read).not.toHaveBeenCalled();
  });
  test("AC-17: client invalidation drops clientInformation", async () => {
    const { provider } = setup();
    await provider.invalidateCredentials("client");
    expect(await provider.clientInformation()).toBeUndefined();
  });
  test("AC-18: client invalidation drops tokens", async () => {
    const { provider } = setup();
    await provider.invalidateCredentials("client");
    expect(await provider.tokens()).toBeUndefined();
  });
  test("AC-19: client invalidation never writes the store", async () => {
    const { provider, write } = setup();
    await provider.invalidateCredentials("client");
    expect(write).not.toHaveBeenCalled();
  });
  test("AC-20: missing verifier throws the specified NaxError", () => {
    const { provider } = setup();
    expect(() => provider.codeVerifier()).toThrow(NaxError);
    expect(() => provider.codeVerifier()).toThrow(
      expect.objectContaining({
        code: "MCP_OAUTH_NO_VERIFIER",
        message: "no PKCE code verifier was saved for this flow",
        context: { stage: "mcp" },
      }),
    );
  });
  test("reads tokens and clients fresh and merges writes against the latest entry", async () => {
    const { provider, setEntry, write } = setup();
    await provider.ready();
    const latest = {
      ...ENTRY,
      clientInformation: { client_id: "new" },
      tokens: { access_token: "new", token_type: "Bearer" },
    };
    setEntry(latest);
    expect(await provider.tokens()).toEqual(latest.tokens);
    expect(await provider.clientInformation()).toEqual(latest.clientInformation);
    setEntry({ ...latest, clientInformation: { client_id: "newer" } });
    await provider.saveTokens(TOKENS);
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      clientInformation: { client_id: "newer" },
      redirectUri: REDIRECT,
      issuer: ISSUER,
      tokens: TOKENS,
    });
  });
  test("serializes concurrent client and token saves before reading each merge base", async () => {
    const firstWriteStarted = Promise.withResolvers<void>();
    const releaseFirstWrite = Promise.withResolvers<void>();
    const { provider, read, write, setEntry } = setup();
    await provider.ready();
    write.mockImplementationOnce(async (entry) => {
      firstWriteStarted.resolve();
      await releaseFirstWrite.promise;
      // Commit only after the gate, modelling an asynchronous host-store write.
      setEntry(entry);
    });
    const client = { ...CLIENT, issuer: ISSUER };
    const tokens = { access_token: "rotated", token_type: "Bearer" };
    const clientSave = provider.saveClientInformation(client);
    await firstWriteStarted.promise;
    const readsBeforeSecondSave = read.mock.calls.length;
    const tokenSave = provider.saveTokens(tokens);
    const readsBeforeFirstWriteCompletes = read.mock.calls.length;
    releaseFirstWrite.resolve();
    await Promise.all([clientSave, tokenSave]);

    expect(readsBeforeFirstWriteCompletes).toBe(readsBeforeSecondSave);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0]).toMatchObject({ clientInformation: client, tokens });
  });
  test("queued client stamp refuses a client replaced before its merge", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { provider, write, setEntry } = setup();
    await provider.ready();
    const replacement = {
      ...ENTRY,
      clientInformation: { client_id: "new-login" },
      tokens: { access_token: "new-session", token_type: "Bearer" },
    };
    write.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      setEntry(replacement);
    });
    const tokenSave = provider.saveTokens(TOKENS);
    await started.promise;
    const clientSave = provider.saveClientInformation({ ...CLIENT, issuer: ISSUER });
    // Let any pre-queue lookup observe the old client before the replacement commits.
    await provider.clientInformation();
    release.resolve();
    await tokenSave;
    await expect(clientSave).rejects.toBeInstanceOf(mcp.McpAuthRequiredError);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await provider.clientInformation()).toEqual(replacement.clientInformation);
    expect(await provider.tokens()).toEqual(replacement.tokens);
  });
  test.each(["read", "write"] as const)(
    "a failed merge %s rejects its save without poisoning queued saves",
    async (failure) => {
      const { provider, read, write } = setup();
      await provider.ready();
      const error = new NaxError("host store failed", "HOST_STORE_FAILED", { stage: "mcp" });
      if (failure === "read") read.mockRejectedValueOnce(error);
      else write.mockRejectedValueOnce(error);
      const tokens = { access_token: "after-failure", token_type: "Bearer" };
      const failedSave = provider.saveTokens(TOKENS);
      const successfulSave = provider.saveTokens(tokens);
      await expect(failedSave).rejects.toBe(error);
      await successfulSave;
      expect(await provider.tokens()).toEqual(tokens);
    },
  );
  test("stamps missing client issuers without replacing existing issuers", async () => {
    const { provider, setEntry } = setup();
    expect(await provider.clientInformation({ issuer: ISSUER })).toEqual({ ...CLIENT, issuer: ISSUER });
    setEntry({ ...ENTRY, clientInformation: { ...CLIENT, issuer: "https://original.test" } });
    expect(await provider.clientInformation({ issuer: ISSUER })).toEqual({
      ...CLIENT,
      issuer: "https://original.test",
    });
  });
  test("same-client issuer stamp merges without dropping tokens and uses the clock", async () => {
    const { provider, write } = setup({ now: () => new Date("2026-06-02T03:04:05Z") });
    await provider.saveClientInformation({ ...CLIENT, issuer: ISSUER });
    expect(write.mock.calls[0]?.[0]).toEqual({
      ...ENTRY,
      clientInformation: { ...CLIENT, issuer: ISSUER },
      savedAt: "2026-06-02T03:04:05.000Z",
    });
  });
  test("configured client issuer stamp writes nothing", async () => {
    const { provider, write } = setup({ oauth: { grant: "authorization_code", clientId: "cfg-1" } });
    await provider.saveClientInformation({ client_id: "cfg-1", issuer: ISSUER });
    expect(write).not.toHaveBeenCalled();
  });
  test("saveTokens stamps the supplied issuer and provides a default timestamp", async () => {
    const { provider, write, setEntry } = setup();
    setEntry(undefined);
    await provider.saveTokens(TOKENS, { issuer: ISSUER });
    expect(write.mock.calls[0]?.[0]).toMatchObject({ url: URL_MCP, issuer: ISSUER, tokens: TOKENS });
    expect(Number.isNaN(Date.parse(write.mock.calls[0]?.[0].savedAt ?? ""))).toBe(false);
  });
  test("metadata keeps scope and the SDK authorization-code settings", () => {
    const { provider } = setup({ oauth: { grant: "authorization_code", scope: "read write" } });
    expect(provider.clientMetadata).toMatchObject({
      scope: "read write",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });
  test("verifier and discovery round trip and can be invalidated independently", async () => {
    const { provider } = setup();
    const discovery = { authorizationServerUrl: ISSUER };
    provider.saveCodeVerifier("verifier");
    provider.saveDiscoveryState(discovery);
    expect(provider.codeVerifier()).toBe("verifier");
    expect(await provider.discoveryState()).toEqual(discovery);
    await provider.invalidateCredentials("verifier");
    expect(() => provider.codeVerifier()).toThrow(NaxError);
    expect(await provider.discoveryState()).toEqual(discovery);
    await provider.invalidateCredentials("discovery");
    expect(await provider.discoveryState()).toBeUndefined();
  });
  test.each(["tokens", "all"] as const)("%s invalidation is non-persistent", async (scope) => {
    const { provider, write } = setup();
    await provider.invalidateCredentials(scope);
    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.clientInformation()).toEqual(scope === "all" ? undefined : CLIENT);
    expect(write).not.toHaveBeenCalled();
  });
  test("ready swallows priming failures but fresh store failures propagate", async () => {
    const read = mock(async () => {
      throw new NaxError("host read failed", "HOST_STORE_FAILED", { stage: "mcp" });
    });
    const provider = mcp.createMcpOAuthProvider({
      mode: "connect",
      serverUrl: URL_MCP,
      clientName: "koda",
      store: { read, write: async () => {} },
    });
    await provider.ready();
    expect(provider.redirectUrl).toBe("http://127.0.0.1/callback");
    await expect(provider.tokens()).rejects.toThrow("host read failed");
  });
});
