import { describe, expect, mock, test } from "bun:test";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/client";
import {
  createMcpOAuthProvider,
  type McpOAuthEntry,
  type McpOAuthPendingSignIn,
  type McpOAuthProviderOptions,
} from "@nathapp/nax-agent/mcp";
import { NaxError } from "#src/infra/nax-error";

const SERVER_URL = "https://mcp.test/mcp";
const REDIRECT = "https://host.test/callback";
const ISSUER = "https://issuer.test";
const TOKENS = { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" };
const DISCOVERY = { authorizationServerUrl: ISSUER } satisfies OAuthDiscoveryState;
const ENTRY: McpOAuthEntry = {
  url: SERVER_URL,
  redirectUri: REDIRECT,
  clientInformation: { client_id: "c-1" },
  tokens: TOKENS,
  savedAt: "2026-01-01T00:00:00.000Z",
};
const RESUME: McpOAuthPendingSignIn = {
  serverUrl: SERVER_URL,
  redirectUri: REDIRECT,
  state: "s-1",
  codeVerifier: "v-1",
  discoveryState: DISCOVERY,
  clientInformation: { client_id: "c-9" },
};

type LoginOptions = Extract<McpOAuthProviderOptions, { mode: "login" }>;

function setup(overrides: Partial<LoginOptions> = {}, entry: McpOAuthEntry | undefined = ENTRY) {
  const read = mock(async () => entry);
  const write = mock(async (_entry: McpOAuthEntry) => {});
  const onRedirect = mock(async (_url: URL) => {});
  const provider = createMcpOAuthProvider({
    mode: "login",
    serverUrl: SERVER_URL,
    clientName: "host-app",
    redirectUri: REDIRECT,
    store: { read, write },
    onRedirect,
    ...overrides,
  });
  return { provider, read, write, onRedirect };
}

describe("createMcpOAuthProvider login mode", () => {
  test("AC-1: reuses a stored client registered for this login redirect", async () => {
    // Use a non-placeholder URI and await priming: this must be the login path, not a connect fallback.
    const { provider } = setup(
      { redirectUri: "https://host.test/other" },
      {
        ...ENTRY,
        redirectUri: "https://host.test/other",
      },
    );
    await provider.ready();
    expect(provider.redirectUrl).toBe("https://host.test/other");
    expect(await provider.clientInformation()).toEqual({ client_id: "c-1" });
    // Reusing the client must not reuse the signed-in session (login still needs a browser flow).
    expect(await provider.tokens()).toBeUndefined();
  });

  test("AC-2: rejects the stored client when the redirect differs", async () => {
    const { provider } = setup({}, { ...ENTRY, redirectUri: "https://other.test/callback" });
    expect(await provider.clientInformation()).toBeUndefined();
  });

  test("AC-3: saveTokens never writes to the host store", async () => {
    const { provider, write } = setup();
    await provider.saveTokens(TOKENS, { issuer: ISSUER });
    expect(write).not.toHaveBeenCalled();
  });

  test("AC-4: saveClientInformation never writes to the host store", async () => {
    const { provider, write } = setup();
    await provider.saveClientInformation({ client_id: "c-new" });
    expect(write).not.toHaveBeenCalled();
  });

  test("AC-5: tokens returns the tokens saved during this login", async () => {
    const { provider } = setup();
    const tokens = { ...TOKENS, access_token: "new-token" };
    await provider.saveTokens(tokens);
    expect(await provider.tokens()).toBe(tokens);
  });

  test("AC-6: forwards the authorization URL to onRedirect", async () => {
    const { provider, onRedirect } = setup();
    const url = new URL(`${ISSUER}/authorize?state=s-1`);
    await provider.redirectToAuthorization(url);
    expect(onRedirect).toHaveBeenCalledTimes(1);
    expect(onRedirect).toHaveBeenCalledWith(url);
  });

  test("AC-7: keeps the same state across calls without resume", () => {
    const { provider } = setup();
    expect(provider.state()).toBe(provider.state());
  });

  test("AC-8: generates a stable 32-byte base64url login state", () => {
    const { provider } = setup();
    const state = provider.state();
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(state, "base64url")).toHaveLength(32);
    expect(provider.state()).toBe(state);
  });

  test("AC-9: restores the pending state", () => {
    expect(setup({ resume: RESUME }).provider.state()).toBe("s-1");
  });

  test("AC-10: restores the pending PKCE verifier", () => {
    expect(setup({ resume: RESUME }).provider.codeVerifier()).toBe("v-1");
  });

  test("AC-11: restores the pending discovery state", async () => {
    expect(await setup({ resume: RESUME }).provider.discoveryState()).toEqual(DISCOVERY);
  });

  test("AC-12: prefers the resumed client over the configured client", async () => {
    const { provider } = setup({ resume: RESUME, oauth: { grant: "authorization_code", clientId: "cfg-1" } });
    expect(await provider.clientInformation()).toEqual({ client_id: "c-9" });
  });

  test("AC-13: prefers a newly saved client over the resumed client", async () => {
    const { provider } = setup({ resume: RESUME });
    await provider.saveClientInformation({ client_id: "c-new" });
    expect(await provider.clientInformation()).toEqual({ client_id: "c-new" });
  });

  test("AC-14: advertises this login redirect rather than the stored redirect", async () => {
    const { provider } = setup({}, { ...ENTRY, redirectUri: "https://old.test/callback" });
    await provider.ready();
    expect(provider.clientMetadata.redirect_uris).toEqual([REDIRECT]);
  });

  test("never uses stored tokens to skip the browser flow", async () => {
    expect(await setup().provider.tokens()).toBeUndefined();
  });

  test("configured client precedes a matching stored client when resume has none", async () => {
    const { provider } = setup({
      resume: { ...RESUME, clientInformation: undefined },
      oauth: { grant: "authorization_code", clientId: "cfg-1", scope: "read write" },
    });
    expect(await provider.clientInformation()).toEqual({ client_id: "cfg-1" });
    expect(provider.clientMetadata).toMatchObject({ client_name: "host-app", scope: "read write" });
  });

  test("saved verifier and discovery replace resumed values and can be invalidated", async () => {
    const { provider, write } = setup({ resume: RESUME });
    provider.saveCodeVerifier("new-verifier");
    provider.saveDiscoveryState({ authorizationServerUrl: "https://new.test" });
    expect(provider.codeVerifier()).toBe("new-verifier");
    expect(await provider.discoveryState()).toEqual({ authorizationServerUrl: "https://new.test" });
    await provider.invalidateCredentials("verifier");
    await provider.invalidateCredentials("discovery");
    expect(() => provider.codeVerifier()).toThrow(NaxError);
    expect(() => provider.codeVerifier()).toThrow("no PKCE code verifier was saved for this flow");
    expect(await provider.discoveryState()).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  test("missing verifier raises the specified safe error", () => {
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

  test.each(["tokens", "client", "all"] as const)(
    "invalidation of %s clears saved login tokens locally",
    async (scope) => {
      const { provider, write } = setup({ resume: RESUME });
      await provider.saveTokens(TOKENS);
      await provider.saveClientInformation({ client_id: "c-new" });
      await provider.invalidateCredentials(scope);
      expect(await provider.tokens()).toBeUndefined();
      expect(await provider.clientInformation()).toEqual({ client_id: scope === "tokens" ? "c-new" : "c-9" });
      expect(write).not.toHaveBeenCalled();
    },
  );

  test("issuer stamping preserves a saved client's issuer and never persists it", async () => {
    const { provider, write } = setup({ resume: RESUME });
    expect(await provider.clientInformation({ issuer: ISSUER })).toEqual({ client_id: "c-9", issuer: ISSUER });
    await provider.saveClientInformation({ client_id: "c-new", issuer: "https://original.test" });
    expect(await provider.clientInformation({ issuer: ISSUER })).toEqual({
      client_id: "c-new",
      issuer: "https://original.test",
    });
    expect(write).not.toHaveBeenCalled();
  });
});
