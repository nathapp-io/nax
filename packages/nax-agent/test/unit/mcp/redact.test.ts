import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { redactMcpReason, redactMcpUrl } from "#src/mcp/redact";

const base: McpServerConfig = { args: [], env: {}, stages: ["*"], timeoutMs: 1000, enabled: true };

describe("redactMcpUrl", () => {
  test("drops credentials and the fragment, and masks every query value", () => {
    const out = redactMcpUrl("https://user:pw@mcp.example.test:8443/a/mcp?token=abc&x=1#frag");
    expect(out).toBe("https://mcp.example.test:8443/a/mcp?token=***&x=***");
  });

  test("keeps a url with no query as scheme, host and path", () => {
    expect(redactMcpUrl("https://mcp.example.test/mcp")).toBe("https://mcp.example.test/mcp");
  });

  test("does not echo an unparseable url", () => {
    expect(redactMcpUrl("not a url")).toBe("(unparseable url)");
  });
});

describe("redactMcpReason", () => {
  test("replaces url credentials, query values and the fragment", () => {
    const server: McpServerConfig = { ...base, url: "https://bob:hunter22@mcp.example.test/mcp?key=sekret99#frag77" };
    const out = redactMcpReason("failed: bob hunter22 sekret99 frag77 at mcp.example.test", server);
    expect(out).toBe("failed: *** *** *** *** at mcp.example.test");
  });

  test("replaces header values and their long tokens, but not short words", () => {
    const server: McpServerConfig = { ...base, command: "x", headers: { Authorization: "Bearer abcd1234" } };
    const out = redactMcpReason("401 for abcd1234 and Bearer abcd1234 on id", server);
    expect(out).toBe("401 for *** and *** on id");
    expect(redactMcpReason("tok stays", { ...base, headers: { H: "tok abcd1234" } })).toBe("tok stays");
  });

  test("replaces encoded and decoded forms of a secret", () => {
    const server: McpServerConfig = { ...base, url: "https://mcp.example.test/mcp?k=a%20b%2Fc" };
    expect(redactMcpReason("saw a b/c and a%20b%2Fc and a%20b%2Fc", server)).toBe("saw *** and *** and ***");
  });

  test("replaces the longer secret whole when one contains another", () => {
    const server: McpServerConfig = { ...base, url: "https://mcp.example.test/mcp?a=tok&b=tokentail" };
    expect(redactMcpReason("got tokentail and tok", server)).toBe("got *** and ***");
  });

  test("copes with an undecodable percent sequence and an unparseable url", () => {
    const bad: McpServerConfig = { ...base, url: "https://mcp.example.test/mcp?k=%E0%A4%A" };
    expect(redactMcpReason("raw %E0%A4%A seen", bad)).toBe("raw *** seen");
    expect(redactMcpReason("nothing to hide", { ...base, url: "::::" })).toBe("nothing to hide");
  });

  test("leaves text alone when the server has no secrets", () => {
    expect(redactMcpReason("plain failure", { ...base, command: "x" })).toBe("plain failure");
  });

  test("replaces a client_credentials server's secret, read from the variable the config names", () => {
    const name = "REDACT_TEST_MCP_SECRET";
    process.env[name] = "sec-9911";
    try {
      const machine: McpServerConfig = {
        ...base,
        url: "https://mcp.example.test/mcp",
        oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: name, issuer: "https://as.test" },
      };
      // The value, never the variable's name: the name is what a failure is allowed to print.
      expect(redactMcpReason(`invalid_client for sec-9911 (${name})`, machine)).toBe(
        `invalid_client for *** (${name})`,
      );
    } finally {
      delete process.env[name];
    }
  });

  test("a client secret variable that is unset redacts nothing", () => {
    delete process.env.REDACT_TEST_MCP_SECRET_UNSET;
    const machine: McpServerConfig = {
      ...base,
      url: "https://mcp.example.test/mcp",
      oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "REDACT_TEST_MCP_SECRET_UNSET" },
    };
    expect(redactMcpReason("plain failure", machine)).toBe("plain failure");
  });
});
