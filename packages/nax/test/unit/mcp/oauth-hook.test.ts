/**
 * `createNaxMcpAuth`'s decision about whether a server gets an auth hook at all (US-008).
 *
 * The rest of the hook needs a live fake OAuth origin, so it is covered by
 * `test/integration/mcp/oauth-connect.test.ts`; what belongs here is the shape-only decision nax's
 * pool wrapper leans on: a server that carries its own credential is left alone.
 */
import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "@/config";
import { createNaxMcpAuth } from "@/mcp/oauth-hook";

/** A server entry of the shape the pool passes the resolver. */
function server(over: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    command: "fake",
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: 1000,
    enabled: true,
    ...over,
  };
}

describe("createNaxMcpAuth", () => {
  test("AC-1: a command server gets no auth hook", () => {
    const sameServerAsUrl = server({ command: undefined, url: "https://h/mcp" });
    expect({
      command: createNaxMcpAuth("s", server()),
      url: typeof createNaxMcpAuth("s", sameServerAsUrl)?.token,
    }).toEqual({
      command: undefined,
      url: "function",
    });
  });

  test("AC-2: a url server whose headers carry an authorization header gets no auth hook", () => {
    const url = { command: undefined, url: "https://h/mcp" };
    const withHeader = server({ ...url, headers: { AUTHORIZATION: "Bearer t1" } });
    expect({
      withHeader: createNaxMcpAuth("s", withHeader),
      withoutHeader: typeof createNaxMcpAuth("s", server(url))?.token,
    }).toEqual({ withHeader: undefined, withoutHeader: "function" });
  });

  test("a url server with no authorization header gets the interactive hook", () => {
    const hook = createNaxMcpAuth(
      "s",
      server({ command: undefined, url: "https://h/mcp", headers: { "X-Key": "k1" } }),
    );
    expect({ token: typeof hook?.token, onUnauthorized: typeof hook?.onUnauthorized }).toEqual({
      token: "function",
      onUnauthorized: "function",
    });
  });

  test("an authorization header in any other case still disables the hook", () => {
    const withHeader = server({ command: undefined, url: "https://h/mcp", headers: { AuThOrIzAtIoN: "Bearer t1" } });
    expect(createNaxMcpAuth("s", withHeader)).toBeUndefined();
  });

  test("a client_credentials block the schema never saw is refused, not sent empty", () => {
    // The schema refuses a machine block without clientId, clientSecretEnv and issuer; a config built
    // outside it reaches here, and a provider with an empty credential would be worse than a refusal.
    const incomplete = server({
      command: undefined,
      url: "https://h/mcp",
      oauth: { grant: "client_credentials", clientSecretEnv: "FAKE_MCP_SECRET" },
    });
    expect(() => createNaxMcpAuth("s", incomplete)).toThrow(/needs clientId, clientSecretEnv and issuer/);
  });
});
