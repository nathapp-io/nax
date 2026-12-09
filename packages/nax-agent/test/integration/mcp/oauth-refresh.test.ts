import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import { type FakeOAuthServer, type FakeOAuthServerOptions, fakeOAuthServer } from "#test/helpers/fake-oauth-server";
import { assertDefined } from "#test/helpers/index";

const NOW = new Date("2026-12-01T12:34:56.000Z");
const origins: FakeOAuthServer[] = [];
afterEach(async () => {
  await Promise.all(origins.splice(0).map((origin) => origin.close()));
});

async function setup(options: FakeOAuthServerOptions = {}) {
  const origin = await fakeOAuthServer(options);
  origins.push(origin);
  const entry = origin.seedEntry();
  const input: mcp.McpOAuthRefreshInput = {
    serverUrl: origin.mcpUrl,
    entry,
    clientName: "host-web",
    signInHint: "run x",
    fetch,
    now: () => NOW,
  };
  return { origin, input };
}
async function refreshed() {
  const { origin, input } = await setup();
  const originalTokens = structuredClone(input.entry.tokens);
  const entry = await mcp.refreshMcpOAuthSession(input);
  expect(origin.tokenRequests).toHaveLength(1);
  expect(origin.tokenRequests[0]?.grant_type).toBe("refresh_token");
  expect(origin.requests.some((request) => request.path === "/mcp")).toBe(false);
  return { origin, input, entry, originalTokens };
}
async function refused(input: mcp.McpOAuthRefreshInput) {
  const error: unknown = await Promise.resolve()
    .then(() => mcp.refreshMcpOAuthSession(input))
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(mcp.McpAuthRequiredError);
  return error;
}

describe("host snapshot OAuth refresh", () => {
  test("AC-1: returns the last issued access token without an MCP connection", async () => {
    const { origin, entry } = await refreshed();
    expect(origin.issuedAccessTokens()).toHaveLength(2);
    expect(entry.tokens?.access_token).toBe(origin.issuedAccessTokens().at(-1));
  });
  test("AC-2: returns the rotated refresh token", async () => {
    const { input, entry } = await refreshed();
    expect(entry.tokens?.refresh_token).toEqual(expect.any(String));
    expect(entry.tokens?.refresh_token).not.toBe(input.entry.tokens?.refresh_token);
  });
  test("AC-3: preserves clientInformation", async () => {
    const { input, entry } = await refreshed();
    expect(entry.clientInformation).toEqual(input.entry.clientInformation);
  });
  test("AC-4: preserves redirectUri", async () => {
    const { input, entry } = await refreshed();
    expect(entry.redirectUri).toBe(input.entry.redirectUri);
  });
  test("AC-5: timestamps with the supplied clock", async () => {
    expect((await refreshed()).entry.savedAt).toBe(NOW.toISOString());
  });
  test("AC-6: leaves the input tokens unchanged", async () => {
    const { input, entry, originalTokens } = await refreshed();
    expect(input.entry.tokens).toEqual(originalTokens);
    expect(entry).not.toBe(input.entry);
    expect(entry.tokens).not.toBe(input.entry.tokens);
  });
  test.each(["unstamped", "discovered"])(
    "entry-level issuer prevents refresh at a changed issuer (token stamp %s)",
    async (stamp) => {
      const { origin, input } = await setup();
      const entry = {
        ...input.entry,
        issuer: "https://original.test",
        // A plain token response is a supported host-store shape.
        tokens: {
          access_token: input.entry.tokens?.access_token,
          refresh_token: input.entry.tokens?.refresh_token,
          token_type: "Bearer",
          ...(stamp === "unstamped" ? {} : { issuer: origin.issuer }),
        },
        clientInformation: { client_id: input.entry.clientInformation?.client_id },
      };
      await refused({ ...input, entry });
      expect(origin.tokenRequests).toHaveLength(0);
    },
  );
  test("AC-7: refused refresh requires sign-in with the host hint", async () => {
    const { origin, input } = await setup({ rejectRefresh: true });
    expect(await refused(input)).toMatchObject({ message: "needs sign-in: run x" });
    expect(origin.tokenRequests.some((request) => request.grant_type === "refresh_token")).toBe(true);
  });
  test("AC-8: echoed refresh token never reaches console.warn", async () => {
    const { origin, input } = await setup({ rejectRefresh: true, echoTokenError: true });
    const token = input.entry.tokens?.refresh_token;
    assertDefined(token, "seeded refresh token");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await refused(input);
      expect(origin.tokenErrors.join(" ")).toContain(String(token));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(String(token));
    } finally {
      warn.mockRestore();
    }
  });
  test("AC-9: echoed refresh token never reaches the rejection message or cause", async () => {
    const { origin, input } = await setup({ rejectRefresh: true, echoTokenError: true });
    const token = input.entry.tokens?.refresh_token;
    assertDefined(token, "seeded refresh token");
    const error = await refused(input);
    expect(origin.tokenErrors.join(" ")).toContain(String(token));
    expect(String(error)).not.toContain(String(token));
    expect(error).not.toHaveProperty("cause");
    expect(JSON.stringify(error)).not.toContain(String(token));
  });
});
