import { describe, expect, test } from "bun:test";
import { MCP_SERVER_ID_RE, parseMcpConfig } from "#src/mcp/config-schema";

describe("parseMcpConfig", () => {
  test("an http server parses with the schema defaults", () => {
    const parsed = parseMcpConfig({ servers: { docs: { url: "https://x.test/mcp" } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.docs).toMatchObject({ timeoutMs: 60_000, enabled: true, headers: {} });
  });

  test("a server id containing the tool-name separator is refused", () => {
    expect(parseMcpConfig({ servers: { a__b: { command: "x" } } }).ok).toBe(false);
  });

  test("a server that sets both command and url is refused", () => {
    const parsed = parseMcpConfig({ servers: { s: { command: "x", url: "https://x.test" } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("set exactly one of command or url");
  });

  test("an unknown server key is refused (strict)", () => {
    expect(parseMcpConfig({ servers: { s: { command: "x", stage: ["run"] } } }).ok).toBe(false);
  });

  test("server ids are lowercase", () => {
    expect(MCP_SERVER_ID_RE.test("Docs")).toBe(false);
  });
});

describe("parseMcpConfig transport", () => {
  test("a url server with transport sse parses with transport sse", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/sse", transport: "sse" } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.transport).toBe("sse");
  });

  test("a url server with no transport carries no transport key", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/mcp" } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect("transport" in parsed.config.servers.s).toBe(false);
  });

  test("a url server with transport http keeps transport http", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/mcp", transport: "http" } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.transport).toBe("http");
  });

  test("a stdio server that sets transport is refused: a command has no transport choice", () => {
    const parsed = parseMcpConfig({ servers: { s: { command: "x", transport: "sse" } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("transport applies only to a url server");
  });

  test("an unknown transport value is a schema error on the transport key, not an unknown key", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/ws", transport: "websocket" } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).not.toContain("Unrecognized key");
    expect(parsed.error).toContain("servers.s.transport");
  });
});

describe("parseMcpConfig oauth", () => {
  test("an authorization_code oauth block keeps its keys and fills grant", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: { clientId: "abc", scope: "read", callbackPort: 33418 } } },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.oauth).toEqual({
      grant: "authorization_code",
      clientId: "abc",
      scope: "read",
      callbackPort: 33418,
    });
  });

  test("an empty oauth block defaults the grant to authorization_code", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/mcp", oauth: {} } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.oauth?.grant).toBe("authorization_code");
  });

  test("a complete client_credentials oauth block keeps its four keys", () => {
    const parsed = parseMcpConfig({
      servers: {
        s: {
          url: "https://x.test/mcp",
          oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "S", issuer: "https://as.test" },
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.oauth).toEqual({
      grant: "client_credentials",
      clientId: "c",
      clientSecretEnv: "S",
      issuer: "https://as.test",
    });
  });

  test("client_credentials missing clientSecretEnv and issuer is refused", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: { grant: "client_credentials", clientId: "c" } } },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("client_credentials needs clientId, clientSecretEnv and issuer");
  });

  test("client_credentials missing clientId is refused", () => {
    const parsed = parseMcpConfig({
      servers: {
        s: {
          url: "https://x.test/mcp",
          oauth: { grant: "client_credentials", clientSecretEnv: "S", issuer: "https://as.test" },
        },
      },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("client_credentials needs clientId, clientSecretEnv and issuer");
  });

  test("clientSecretEnv under the default authorization_code grant is refused", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: { clientId: "c", clientSecretEnv: "S" } } },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("clientSecretEnv and issuer apply only to client_credentials");
  });

  test("issuer under the default authorization_code grant is refused", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: { clientId: "c", issuer: "https://as.test" } } },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("clientSecretEnv and issuer apply only to client_credentials");
  });

  test("callbackPort on a client_credentials block is refused", () => {
    const parsed = parseMcpConfig({
      servers: {
        s: {
          url: "https://x.test/mcp",
          oauth: {
            grant: "client_credentials",
            clientId: "c",
            clientSecretEnv: "S",
            issuer: "https://as.test",
            callbackPort: 33418,
          },
        },
      },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("callbackPort applies only to authorization_code");
  });

  test("oauth on a stdio server is refused", () => {
    const parsed = parseMcpConfig({ servers: { s: { command: "x", oauth: {} } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("oauth applies only to a url server");
  });

  test.each(["authorization", "Authorization", "AUTHORIZATION"])(
    "oauth together with a %s header is refused",
    (header) => {
      const parsed = parseMcpConfig({
        servers: { s: { url: "https://x.test/mcp", oauth: {}, headers: { [header]: "Bearer t" } } },
      });
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error).toContain("oauth and an Authorization header cannot both be set");
    },
  );

  test("an unrelated static header alongside oauth is accepted", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: {}, headers: { "x-tenant": "t" } } },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s.headers).toEqual({ "x-tenant": "t" });
  });

  test("an unknown oauth key is refused (strict)", () => {
    const parsed = parseMcpConfig({
      servers: { s: { url: "https://x.test/mcp", oauth: { clientId: "c", tokenUrl: "https://x.test" } } },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("Unrecognized key");
    expect(parsed.error).toContain("servers.s.oauth");
  });

  test.each([0, 70_000, 33418.5])("a callbackPort of %p is refused", (callbackPort) => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/mcp", oauth: { callbackPort } } } });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("servers.s.oauth.callbackPort");
  });

  test("a url server with no oauth block keeps the server defaults and carries no oauth key", () => {
    const parsed = parseMcpConfig({ servers: { s: { url: "https://x.test/mcp" } } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.s).toEqual({
      url: "https://x.test/mcp",
      headers: {},
      args: [],
      env: {},
      stages: [],
      timeoutMs: 60_000,
      enabled: true,
    });
    expect("oauth" in parsed.config.servers.s).toBe(false);
    expect("transport" in parsed.config.servers.s).toBe(false);
  });
});
