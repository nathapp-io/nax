import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type FakeOAuthServer, fakeOAuthServer } from "#test/helpers/fake-oauth-server";

async function json(response: Response | Promise<Response>): Promise<Record<string, unknown>> {
  return z.record(z.string(), z.unknown()).parse(await (await response).json());
}
const servers: FakeOAuthServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
async function start(opts: Parameters<typeof fakeOAuthServer>[0] = {}): Promise<FakeOAuthServer> {
  const server = await fakeOAuthServer(opts);
  servers.push(server);
  return server;
}
function mint(server: FakeOAuthServer): Promise<Response> {
  return fetch(`${server.issuer}/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: "client" }),
  });
}
async function register(server: FakeOAuthServer): Promise<Response> {
  return fetch(`${server.issuer}/register`, {
    method: "POST",
    body: JSON.stringify({ redirect_uris: ["https://host.test/callback"] }),
  });
}
async function codeExchange(server: FakeOAuthServer): Promise<Response> {
  const client = await json(register(server));
  const verifier = "test-verifier";
  const url = new URL(`${server.issuer}/authorize`);
  url.search = new URLSearchParams({
    client_id: z.string().parse(client.client_id),
    redirect_uri: "https://host.test/callback",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: "test-state",
  }).toString();
  const approved = await fetch(url, { redirect: "manual" });
  const callback = new URL(approved.headers.get("location") ?? "https://missing.test");
  return fetch(`${server.issuer}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code") ?? "",
      code_verifier: verifier,
      redirect_uri: "https://host.test/callback",
      client_id: z.string().parse(client.client_id),
    }),
  });
}

describe("fakeOAuthServer", () => {
  test("default discovery answers status 200", async () => {
    const server = await start();
    expect((await fetch(`${server.issuer}/.well-known/oauth-authorization-server`)).status).toBe(200);
  });
  test("default discovery issuer is its own origin", async () => {
    const server = await start();
    const metadata = await json(fetch(`${server.issuer}/.well-known/oauth-authorization-server`));
    expect(metadata.issuer).toBe(server.issuer);
  });
  test("omitExpiresIn omits expiry from client credentials tokens", async () => {
    const server = await start({ preRegistered: { clientId: "client" }, omitExpiresIn: true });
    const response = await mint(server);
    expect(response.status).toBe(200);
    const tokens = await json(response);
    expect(z.string().parse(tokens.access_token)).toBeString();
    expect(tokens).not.toHaveProperty("expires_in");
  });
  test("rejectRegistration answers status 400", async () => {
    expect((await register(await start({ rejectRegistration: true }))).status).toBe(400);
  });
  test("rejectRegistration answers invalid_client_metadata", async () => {
    const response = await register(await start({ rejectRegistration: true }));
    expect(await json(response)).toEqual({
      error: "invalid_client_metadata",
      error_description: "rejected secret-reg-1",
    });
  });
  test("issuedAccessTokens records tokens in issuance order and returns a snapshot", async () => {
    const server = await start({ preRegistered: { clientId: "client" } });
    expect(server.issuedAccessTokens()).toEqual([]);
    const first = await json(mint(server));
    const snapshot = server.issuedAccessTokens();
    const second = await json(mint(server));
    expect(server.issuedAccessTokens()).toEqual([
      z.string().parse(first.access_token),
      z.string().parse(second.access_token),
    ]);
    expect(server.issuedAccessTokens().at(-1)).toBe(z.string().parse(second.access_token));
    expect(snapshot).toEqual([z.string().parse(first.access_token)]);
    expect(second.expires_in).toBe(3600);
  });
  test("tokenAnswerWithoutAccessToken returns a malformed successful code answer", async () => {
    const server = await start({ tokenAnswerWithoutAccessToken: true });
    const response = await codeExchange(server);
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ token_type: "Bearer" });
    expect(server.issuedAccessTokens()).toEqual([]);
    expect(server.tokenRequests[0]?.code_verifier).toBe("test-verifier");
  });
  test("default code exchange issues tokens and records refresh_token on refresh", async () => {
    const server = await start({ omitExpiresIn: true });
    const tokens = await json(codeExchange(server));
    expect(z.string().parse(tokens.access_token)).toBeString();
    expect(tokens).not.toHaveProperty("expires_in");
    const response = await fetch(`${server.issuer}/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: z.string().parse(tokens.refresh_token) }),
    });
    expect(response.status).toBe(200);
    expect(server.tokenRequests[1]?.refresh_token).toBe(z.string().parse(tokens.refresh_token));
    const refreshed = await json(response);
    expect(refreshed).not.toHaveProperty("expires_in");
    expect(server.issuedAccessTokens()).toEqual([
      z.string().parse(tokens.access_token),
      z.string().parse(refreshed.access_token),
    ]);
  });
});
