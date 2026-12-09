import { describe, expect, test } from "bun:test";
import {
  type McpOAuthConfig,
  type McpOAuthEntry,
  type McpOAuthPendingSignIn,
  McpOAuthSignInError,
  type McpOAuthStore,
} from "@nathapp/nax-agent/mcp";
import { NaxError } from "#src/infra/nax-error";

describe("McpOAuthSignInError", () => {
  test("is a NaxError", () => {
    expect(new McpOAuthSignInError("m", "state_mismatch")).toBeInstanceOf(NaxError);
  });
  test("has the sign-in failure code", () => {
    expect(new McpOAuthSignInError("m", "state_mismatch").code).toBe("MCP_OAUTH_SIGN_IN_FAILED");
  });
  test("has the supplied reason", () => {
    expect(new McpOAuthSignInError("m", "state_mismatch").reason).toBe("state_mismatch");
  });
  test("has only stage and reason in context", () => {
    expect(new McpOAuthSignInError("m", "state_mismatch").context).toEqual({ stage: "mcp", reason: "state_mismatch" });
  });
  test.each(["state_mismatch", "begin_failed", "exchange_refused"] as const)(
    "keeps message but no cause for %s",
    (reason) => {
      const error = new McpOAuthSignInError("m", reason);
      expect(error.message).toBe("m");
      expect(error.cause).toBeUndefined();
      expect(error.context).toEqual({ stage: "mcp", reason });
    },
  );
});

describe("McpOAuthStore", () => {
  test("a typed reader resolves the supplied entry", async () => {
    const entry: McpOAuthEntry = { url: "https://x.test/mcp", savedAt: "2026-01-01T00:00:00Z" };
    let current: McpOAuthEntry | undefined;
    const store: McpOAuthStore = {
      read: async () => current,
      write: async (value) => {
        current = value;
      },
    };
    const read = (value: McpOAuthStore): Promise<McpOAuthEntry | undefined> => value.read();
    expect(await read(store)).toBeUndefined();
    await store.write(entry);
    expect(await read(store)).toBe(entry);
    expect((await read(store))?.url).toBe("https://x.test/mcp");
  });
  test("pending sign-in and OAuth config are available from the public entry", () => {
    const pending: McpOAuthPendingSignIn = {
      serverUrl: "https://x.test/mcp",
      redirectUri: "https://host.test/callback",
      state: "state",
      codeVerifier: "verifier",
      discoveryState: { issuer: "https://x.test" },
    };
    const config: McpOAuthConfig = { grant: "authorization_code" };
    expect(pending.discoveryState).toEqual({ issuer: "https://x.test" });
    expect(config.grant).toBe("authorization_code");
  });
});
