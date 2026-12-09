import { afterEach, expect, mock, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";
import { _mcpOAuthWebDeps } from "#src/mcp/oauth-web";

const pending: mcp.McpOAuthPendingSignIn = {
  serverUrl: "https://mcp.test/mcp",
  redirectUri: "https://host.test/cb",
  state: "state-1",
  codeVerifier: "secret-verifier",
  clientInformation: { client_id: "client-1" },
  discoveryState: {
    authorizationServerUrl: "https://issuer.test",
    authorizationServerMetadata: {
      issuer: "https://issuer.test",
      authorization_endpoint: "https://issuer.test/authorize",
      token_endpoint: "https://issuer.test/token",
      response_types_supported: ["code"],
    },
    resourceMetadata: { resource: "https://mcp.test/mcp", authorization_servers: ["https://issuer.test"] },
  },
};
const INPUT = { pending, clientName: "host", callback: { state: pending.state, code: "secret-code" }, fetch };
const originalAuth = _mcpOAuthWebDeps.auth;
afterEach(() => {
  _mcpOAuthWebDeps.auth = originalAuth;
});

async function failure(input: Parameters<typeof mcp.finishMcpOAuthSignIn>[0], reason = "exchange_refused") {
  // Await inside a callback so a missing finish export is also an observable RED failure.
  const error = await Promise.resolve()
    .then(() => mcp.finishMcpOAuthSignIn(input))
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(mcp.McpOAuthSignInError);
  expect(error).toMatchObject({ reason });
  expect(error).not.toHaveProperty("cause");
  return error;
}
function unusedFetch() {
  const spy = mock(async () => {
    throw new Error("fetch must not run");
  });
  return { spy, fetch: Object.assign(spy, fetch) };
}

test("AC-8: foreign state rejects without fetch", async () => {
  const host = unusedFetch();
  await failure({ ...INPUT, fetch: host.fetch, callback: { state: "other", code: "code" } }, "state_mismatch");
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-9: absent state rejects without a cause", async () => {
  const error = await failure({ ...INPUT, callback: { code: "code" } }, "state_mismatch");
  if (!(error instanceof mcp.McpOAuthSignInError)) throw new Error("expected sign-in error");
  expect(error.cause).toBeUndefined();
});
test("AC-10: access_denied is reported without fetch", async () => {
  const host = unusedFetch();
  const error = await failure({
    ...INPUT,
    fetch: host.fetch,
    callback: { state: pending.state, error: "access_denied" },
  });
  expect(String(error)).toContain("access_denied");
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-11: empty code rejects without fetch", async () => {
  const host = unusedFetch();
  await failure({ ...INPUT, fetch: host.fetch, callback: { state: pending.state, code: "" } });
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-12: callback error strips terminal controls", async () => {
  const error = await failure({ ...INPUT, callback: { state: pending.state, error: "x\u001b[2Jy\u009f" } });
  expect(String(error)).toContain("x[2Jy");
  expect(String(error)).not.toContain("\u001b");
  expect(String(error)).not.toContain("\u009f");
});
test("AC-16: client_credentials rejects with exchange_refused before state validation", async () => {
  await failure({ ...INPUT, oauth: { grant: "client_credentials" }, callback: {} });
});
test("AC-17: client_credentials makes no request", async () => {
  const host = unusedFetch();
  await failure({ ...INPUT, oauth: { grant: "client_credentials" }, fetch: host.fetch });
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-18: absent state makes no request", async () => {
  const host = unusedFetch();
  await failure({ ...INPUT, fetch: host.fetch, callback: { code: "code" } }, "state_mismatch");
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-19: absent code rejects before any request", async () => {
  const host = unusedFetch();
  await failure({ ...INPUT, fetch: host.fetch, callback: { state: pending.state } });
  expect(host.spy).not.toHaveBeenCalled();
});
test("AC-20: network failure during exchange rejects safely", async () => {
  const requested: string[] = [];
  const spy = mock(async (url: string | URL | Request) => {
    requested.push(url instanceof Request ? url.url : String(url));
    throw new Error("network offline");
  });
  const error = await failure({ ...INPUT, fetch: Object.assign(spy, fetch) });
  expect(String(error)).toContain("network offline");
  expect(spy).toHaveBeenCalled();
  expect(requested).toContain("https://issuer.test/token");
});
test("AC-21: exchange errors redact both code and verifier", async () => {
  _mcpOAuthWebDeps.auth = async () => {
    throw new Error(`refused ${INPUT.callback.code} and ${pending.codeVerifier}`);
  };
  const error = await failure(INPUT);
  expect(String(error)).toContain("refused [redacted] and [redacted]");
  expect(String(error)).not.toContain(INPUT.callback.code);
  expect(String(error)).not.toContain(pending.codeVerifier);
});

test.each(["\u0000", "\u001b", "\u007f", "\u009f"])(
  "AC-21: exchange errors redact secrets containing control character %j",
  async (control) => {
    const code = `secret-${control}code`;
    const codeVerifier = `secret-${control}verifier`;
    _mcpOAuthWebDeps.auth = async () => {
      throw new Error(`refused ${code} and ${codeVerifier}${control}`);
    };
    const error = await failure({
      ...INPUT,
      callback: { ...INPUT.callback, code },
      pending: { ...pending, codeVerifier },
    });
    expect(String(error)).toContain("refused [redacted] and [redacted]");
    expect(String(error)).not.toContain("secret-code");
    expect(String(error)).not.toContain("secret-verifier");
    expect(String(error)).not.toContain(control);
  },
);

test.each(["\u0000", "\u001b", "\u007f", "\u009f"])(
  "AC-21: stripping inserted control %j cannot reconstruct code or verifier",
  async (control) => {
    _mcpOAuthWebDeps.auth = async () => {
      throw new Error(`refused secret-${control}code and secret-${control}verifier`);
    };
    const error = await failure(INPUT);
    expect(String(error)).toContain("refused [redacted] and [redacted]");
    expect(String(error)).not.toContain(INPUT.callback.code);
    expect(String(error)).not.toContain(pending.codeVerifier);
    expect(String(error)).not.toContain(control);
  },
);

test("empty callback error is absent and issuer falls back to discovery URL", async () => {
  _mcpOAuthWebDeps.auth = async (provider) => {
    await provider.saveTokens({ access_token: "access", token_type: "Bearer" });
    return "AUTHORIZED";
  };
  const entry = await mcp.finishMcpOAuthSignIn({
    ...INPUT,
    pending: { ...pending, discoveryState: { authorizationServerUrl: "https://fallback.test" } },
    callback: { ...INPUT.callback, error: "" },
  });
  expect(entry.issuer).toBe("https://fallback.test");
  expect(Number.isNaN(Date.parse(entry.savedAt))).toBe(false);
});
test("unexpected SDK redirect rejects rather than starting another flow", async () => {
  _mcpOAuthWebDeps.auth = async (provider) => {
    await provider.redirectToAuthorization(new URL("https://issuer.test/authorize"));
    return "REDIRECT";
  };
  await failure(INPUT);
});
test("SDK completion without tokens rejects", async () => {
  _mcpOAuthWebDeps.auth = async () => "AUTHORIZED";
  await failure(INPUT);
});
