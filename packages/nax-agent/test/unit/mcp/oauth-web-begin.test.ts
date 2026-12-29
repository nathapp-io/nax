import { afterEach, expect, mock, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";

const INPUT = {
  serverUrl: "https://mcp.test/mcp",
  redirectUri: "https://host.test/cb",
  clientName: "host",
  fetch,
};

// MCP-only seams cannot live on ./internal: that entry must never load the SDK.
async function seam() {
  return (await import("#src/mcp/oauth-web"))._mcpOAuthWebDeps;
}
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});
async function replaceAuth(auth: Awaited<ReturnType<typeof seam>>["auth"]) {
  const deps = await seam();
  const original = deps.auth;
  restore = () => {
    deps.auth = original;
  };
  deps.auth = auth;
}

async function expectBeginFailure(promise: Promise<unknown>) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(mcp.McpOAuthSignInError);
  expect(error).toMatchObject({ reason: "begin_failed" });
  expect(error).not.toHaveProperty("cause");
  return error;
}

test("AC-15: client_credentials rejects with begin_failed", async () => {
  await expectBeginFailure(mcp.beginMcpOAuthSignIn({ ...INPUT, oauth: { grant: "client_credentials" } }));
});
test("AC-16: client_credentials never calls fetch", async () => {
  const spy = mock(async () => new Response());
  await expectBeginFailure(
    mcp.beginMcpOAuthSignIn({ ...INPUT, oauth: { grant: "client_credentials" }, fetch: Object.assign(spy, fetch) }),
  );
  expect(spy).not.toHaveBeenCalled();
});
test("AC-17: network failure rejects with begin_failed", async () => {
  const spy = mock(async () => {
    throw new Error("network offline");
  });
  await expectBeginFailure(mcp.beginMcpOAuthSignIn({ ...INPUT, fetch: Object.assign(spy, fetch) }));
  expect(spy.mock.calls.length).toBeGreaterThan(0);
});
test("AC-18: discovery failure rejects with begin_failed", async () => {
  const discovery = mock(
    async () => new Response("not JSON metadata", { headers: { "content-type": "application/json" } }),
  );
  await expectBeginFailure(mcp.beginMcpOAuthSignIn({ ...INPUT, fetch: Object.assign(discovery, fetch) }));
  expect(discovery.mock.calls.length).toBeGreaterThan(0);
});
test("AC-19: authorization start failure rejects with begin_failed and scrubs verifier and controls", async () => {
  await replaceAuth(async (provider) => {
    await provider.saveCodeVerifier("secret-verifier");
    throw new Error("start\u0000\u009ffailed secret-verifier");
  });
  const error = await expectBeginFailure(mcp.beginMcpOAuthSignIn(INPUT));
  expect(String(error)).toContain("startfailed [redacted]");
  expect(String(error)).not.toContain("secret-verifier");
});
test("AC-20: SDK completion without onRedirect rejects with begin_failed", async () => {
  await replaceAuth(async () => "AUTHORIZED");
  await expectBeginFailure(mcp.beginMcpOAuthSignIn(INPUT));
});
