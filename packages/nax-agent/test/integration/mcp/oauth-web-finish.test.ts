import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import { type FakeOAuthServer, fakeOAuthServer } from "#test/helpers/fake-oauth-server";
import { assertDefined } from "#test/helpers/index";

const REDIRECT_URI = "https://host.test/cb";
const NOW = new Date("2026-12-01T12:34:56.000Z");
let server: FakeOAuthServer;
beforeEach(async () => {
  server = await fakeOAuthServer();
});
afterEach(async () => {
  await server.close();
});

async function authorize() {
  const begun = await mcp.beginMcpOAuthSignIn({
    serverUrl: server.mcpUrl,
    redirectUri: REDIRECT_URI,
    clientName: "host-web",
    fetch,
  });
  const response = await fetch(begun.authorizationUrl, { redirect: "manual" });
  const location = response.headers.get("location");
  assertDefined(location, "authorization callback location");
  const callbackUrl = new URL(location);
  const code = callbackUrl.searchParams.get("code");
  const state = callbackUrl.searchParams.get("state");
  assertDefined(code, "authorization code");
  assertDefined(state, "callback state");
  return { pending: begun.pending, callback: { code, state }, clientName: "host-web", fetch, now: () => NOW };
}
async function finish() {
  const input = await authorize();
  return { input, entry: await mcp.finishMcpOAuthSignIn(input) };
}
async function expectRefused(input: mcp.McpOAuthFinishInput) {
  const error = await Promise.resolve()
    .then(() => mcp.finishMcpOAuthSignIn(input))
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(mcp.McpOAuthSignInError);
  expect(error).toMatchObject({ reason: "exchange_refused" });
  expect(error).not.toHaveProperty("cause");
  return error;
}

describe("resumed web OAuth exchange", () => {
  test("AC-1: returns the last issued access token", async () => {
    const { entry } = await finish();
    const issued = server.issuedAccessTokens();
    expect(issued.length).toBeGreaterThan(0);
    expect(entry.tokens?.access_token).toBe(issued.at(-1));
  });
  test("AC-2: returns the host redirect URI", async () => {
    expect((await finish()).entry.redirectUri).toBe(REDIRECT_URI);
  });
  test("AC-3: returns the server URL", async () => {
    expect((await finish()).entry.url).toBe(server.mcpUrl);
  });
  test("AC-4: returns the discovered issuer", async () => {
    expect((await finish()).entry.issuer).toBe(server.issuer);
  });
  test("AC-5: returns the client registered by begin", async () => {
    const { entry, input } = await finish();
    expect(server.registrations).toHaveLength(1);
    expect(entry.clientInformation?.client_id).toBe(server.registrations[0]?.client_id);
    expect(entry.clientInformation?.client_id).toBe(input.pending.clientInformation?.client_id);
  });
  test("AC-6: timestamps the entry with the supplied clock", async () => {
    expect((await finish()).entry.savedAt).toBe(NOW.toISOString());
  });
  test("AC-7: redeems with the pending PKCE verifier", async () => {
    const { input } = await finish();
    const requests = server.tokenRequests.filter((r) => r.grant_type === "authorization_code");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.code_verifier).toBe(input.pending.codeVerifier);
  });
  test("AC-13: refused exchange never exposes code or verifier", async () => {
    await server.close();
    server = await fakeOAuthServer({ rejectCodeExchange: true, echoTokenError: true });
    const input = await authorize();
    const error = await expectRefused(input);
    expect(server.tokenErrors.length).toBeGreaterThan(0);
    expect(server.tokenErrors.join(" ")).toContain(input.callback.code);
    expect(String(error)).not.toContain(input.callback.code);
    expect(String(error)).not.toContain(input.pending.codeVerifier);
    // Keep the SDK's existing single retry on a refused exchange.
    expect(server.tokenRequests.filter((r) => r.grant_type === "authorization_code")).toHaveLength(2);
  });
  test("AC-14: token answer without access_token is refused", async () => {
    await server.close();
    server = await fakeOAuthServer({ tokenAnswerWithoutAccessToken: true });
    await expectRefused(await authorize());
    expect(server.tokenRequests.some((r) => r.grant_type === "authorization_code")).toBe(true);
  });
  test("AC-15: foreign issuer refuses before any code exchange", async () => {
    const input = await authorize();
    await expectRefused({ ...input, callback: { ...input.callback, iss: "https://evil.test" } });
    expect(server.tokenRequests.filter((r) => r.grant_type === "authorization_code")).toHaveLength(0);
  });
  test("missing protected-resource discovery can be retried during finish", async () => {
    await server.close();
    server = await fakeOAuthServer({ protectedResourceMetadata: false });
    const input = await authorize();
    const before = server.requests.length;
    const entry = await mcp.finishMcpOAuthSignIn(input);
    expect(entry.tokens?.access_token).toBe(server.issuedAccessTokens().at(-1));
    expect(server.requests.slice(before).some((r) => r.path.includes("oauth-protected-resource"))).toBe(true);
  });
});
