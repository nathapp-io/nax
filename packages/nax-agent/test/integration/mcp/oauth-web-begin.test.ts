import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import { type FakeOAuthServer, fakeOAuthServer } from "#test/helpers/fake-oauth-server";

const REDIRECT_URI = "https://host.test/cb";
const CLIENT_NAME = "host-web";
let server: FakeOAuthServer;

beforeEach(async () => {
  server = await fakeOAuthServer();
});
afterEach(async () => {
  await server.close();
});

function begin(overrides: Partial<mcp.McpOAuthBeginInput> = {}) {
  return mcp.beginMcpOAuthSignIn({
    serverUrl: server.mcpUrl,
    redirectUri: REDIRECT_URI,
    clientName: CLIENT_NAME,
    fetch,
    ...overrides,
  });
}

describe("web OAuth begin against the real fake server", () => {
  test("AC-1: registers one client for the host callback", async () => {
    await begin();
    expect(server.registrations).toHaveLength(1);
    expect(server.registrations[0]?.redirect_uris).toEqual([REDIRECT_URI]);
  });
  test("AC-2: registers the supplied client name", async () => {
    await begin();
    const request = server.requests.find((r) => r.method === "POST" && r.path === "/register");
    expect(JSON.parse(request?.body ?? "{}").client_name).toBe(CLIENT_NAME);
  });
  test("AC-3: returns the server authorize URL", async () => {
    const { authorizationUrl } = await begin();
    expect(authorizationUrl.origin).toBe(server.issuer);
    expect(authorizationUrl.pathname).toBe("/authorize");
  });
  test("AC-4: authorization uses the host redirect URI", async () => {
    expect((await begin()).authorizationUrl.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
  });
  test("AC-5: authorization uses S256 PKCE", async () => {
    expect((await begin()).authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
  });
  test("AC-6: authorization state equals pending state", async () => {
    const { authorizationUrl, pending } = await begin();
    expect(pending.state).not.toBe("");
    expect(authorizationUrl.searchParams.get("state")).toBe(pending.state);
  });
  test("AC-7: pending includes a non-empty verifier", async () => {
    expect((await begin()).pending.codeVerifier.length).toBeGreaterThan(0);
  });
  test("AC-8: pending identifies the server URL", async () => {
    expect((await begin()).pending.serverUrl).toBe(server.mcpUrl);
  });
  test("AC-9: pending identifies the host redirect URI", async () => {
    expect((await begin()).pending.redirectUri).toBe(REDIRECT_URI);
  });
  test("AC-10: pending discovery identifies the authorization server origin", async () => {
    const { pending } = await begin();
    expect(new URL(String(pending.discoveryState.authorizationServerUrl)).origin).toBe(server.issuer);
  });
  test("AC-11: reuses a registered client for the same redirect URI", async () => {
    const first = await begin();
    const before = server.requests.length;
    const second = await begin({
      entry: {
        url: server.mcpUrl,
        redirectUri: REDIRECT_URI,
        clientInformation: first.pending.clientInformation,
        savedAt: new Date().toISOString(),
      },
    });
    expect(second.pending.clientInformation?.client_id).toBe(first.pending.clientInformation?.client_id);
    expect(server.requests.slice(before).filter((r) => r.method === "POST" && r.path === "/register")).toHaveLength(0);
  });
  test("AC-12: authorization carries the requested scope", async () => {
    expect(
      (await begin({ oauth: { grant: "authorization_code", scope: "read write" } })).authorizationUrl.searchParams.get(
        "scope",
      ),
    ).toBe("read write");
  });
  test("AC-13: every request goes through the host fetch", async () => {
    const spy = mock((...args: Parameters<typeof fetch>) => fetch(...args));
    await begin({ fetch: Object.assign(spy, fetch) });
    expect(server.requests.length).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalledTimes(server.requests.length);
  });
  test("AC-14: registration refusal is a secret-safe begin_failed error", async () => {
    await server.close();
    server = await fakeOAuthServer({ rejectRegistration: true });
    const error = await begin().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mcp.McpOAuthSignInError);
    expect(error).toMatchObject({ reason: "begin_failed" });
    expect(String(error)).not.toContain("secret-reg-1");
    expect(error).not.toHaveProperty("cause");
  });
  test("ignores an entry bound to a different server URL", async () => {
    const first = await begin();
    await begin({
      entry: {
        url: "https://other.test/mcp",
        redirectUri: REDIRECT_URI,
        clientInformation: first.pending.clientInformation,
        savedAt: new Date().toISOString(),
      },
    });
    expect(server.registrations).toHaveLength(2);
  });
});
