import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import { type FakeOAuthServer, type FakeOAuthServerOptions, fakeOAuthServer } from "#test/helpers/fake-oauth-server";
import { assertDefined } from "#test/helpers/index";

const CLIENT_ID = "m-1";
const SECRET = "machine-test-secret";
const NOW = new Date("2026-12-01T12:34:56.000Z");
const origins: FakeOAuthServer[] = [];
afterEach(async () => {
  await Promise.all(origins.splice(0).map((origin) => origin.close()));
});

async function setup(options: FakeOAuthServerOptions = {}) {
  const origin = await fakeOAuthServer({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET }, ...options });
  origins.push(origin);
  return {
    origin,
    input: {
      clientId: CLIENT_ID,
      clientSecret: SECRET,
      issuer: origin.issuer,
      serverUrl: origin.mcpUrl,
      fetch,
      now: () => NOW,
    },
  };
}

type MintInput = Parameters<typeof mcp.mintMcpClientCredentialsToken>[0];
async function refused(input: MintInput) {
  const error: unknown = await mcp.mintMcpClientCredentialsToken(input).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(mcp.McpAuthRequiredError);
  return error;
}

async function mismatched() {
  const { origin, input } = await setup();
  const error = await refused({ ...input, issuer: "https://other.test" });
  return { origin, error };
}

async function refusedClient() {
  const { origin, input } = await setup({
    preRegistered: { clientId: CLIENT_ID, clientSecret: "accepted-test-secret" },
    echoTokenError: true,
  });
  const error = await refused(input);
  expect(origin.tokenRequests.some((request) => request.client_secret === SECRET)).toBe(true);
  return { origin, error };
}

describe("mintMcpClientCredentialsToken", () => {
  test("AC-4: returns the last access token issued for pre-registered m-1", async () => {
    const { origin, input } = await setup();
    const result = await mcp.mintMcpClientCredentialsToken({ ...input, scope: "read" });
    expect(origin.issuedAccessTokens()).toHaveLength(1);
    const issuedToken = origin.issuedAccessTokens().at(-1);
    assertDefined(issuedToken, "issued machine token");
    expect(result.accessToken).toBe(issuedToken);
    expect(origin.tokenRequests).toEqual([
      { grant_type: "client_credentials", client_id: CLIENT_ID, client_secret: SECRET },
    ]);
    expect(origin.requests.find((request) => request.path === "/token")?.body).toContain("scope=read");
  });

  test("AC-5: computes expiry from the supplied clock plus 3600 seconds", async () => {
    const { input } = await setup();
    expect((await mcp.mintMcpClientCredentialsToken(input)).expiresAt).toEqual(new Date(NOW.getTime() + 3_600_000));
  });

  test("AC-6: omits expiresAt when expires_in is absent", async () => {
    const { input } = await setup({ omitExpiresIn: true });
    expect(await mcp.mintMcpClientCredentialsToken(input)).not.toHaveProperty("expiresAt");
  });

  test("AC-7: a mismatched issuer rejects with a sign-in error", async () => {
    expect((await mismatched()).error).toBeInstanceOf(mcp.McpAuthRequiredError);
  });

  test("AC-8: an issuer mismatch sends no token request carrying the secret", async () => {
    const { origin } = await mismatched();
    expect(origin.requests.length).toBeGreaterThan(0);
    expect(origin.tokenRequests).toEqual([]);
  });

  test.each([400, 200])(
    "AC-9: an echoed secret on HTTP %i reaches neither rejection nor console.warn",
    async (status) => {
      const { origin, input } = await setup({
        preRegistered: { clientId: CLIENT_ID, clientSecret: "accepted-test-secret" },
        echoTokenError: true,
        tokenErrorStatus: status,
      });
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const error = await refused(input);
        const description = origin.tokenErrors.at(-1);
        assertDefined(description, "server echoed the client secret");
        expect(description).toContain(SECRET);
        expect(origin.tokenRefusalStatuses.at(-1)).toBe(status);
        expect(String(error)).not.toContain(SECRET);
        expect(String(error)).not.toContain(description);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(description);
        expect(JSON.stringify(error)).not.toContain(SECRET);
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("AC-10: a refused client has the fixed refusal message", async () => {
    expect((await refusedClient()).error).toMatchObject({ message: "needs sign-in: client credentials were refused" });
  });

  test("AC-11: a mismatched issuer has the fixed refusal message", async () => {
    expect((await mismatched()).error).toMatchObject({ message: "needs sign-in: client credentials were refused" });
  });

  test("uses the current clock by default", async () => {
    const { input } = await setup();
    const before = Date.now();
    const result = await mcp.mintMcpClientCredentialsToken({ ...input, now: undefined });
    assertDefined(result.expiresAt, "default expiry");
    expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(result.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  test("threads the host signal into OAuth fetch requests", async () => {
    const { input } = await setup();
    const signal = new AbortController().signal;
    const seen: (AbortSignal | null | undefined)[] = [];
    const fetchFn = Object.assign(
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push(init?.signal);
        return await fetch(url, init);
      },
      { preconnect: fetch.preconnect },
    );
    await mcp.mintMcpClientCredentialsToken({ ...input, fetch: fetchFn, signal });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((given) => given === signal)).toBe(true);
  });
});
