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
