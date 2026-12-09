import { describe, expect, mock, test } from "bun:test";
import { ClientCredentialsProvider } from "@modelcontextprotocol/client";
import * as mcp from "@nathapp/nax-agent/mcp";

const options = { clientId: "m-1", clientSecret: "", issuer: "https://issuer.test" };
const serverUrl = "https://resource.test/mcp";

function unavailableFetch() {
  return Object.assign(
    mock(async (): Promise<Response> => {
      throw new TypeError("network unavailable with sensitive request values");
    }),
    { preconnect: fetch.preconnect },
  );
}

async function networkFailure() {
  const fetchFn = unavailableFetch();
  const error: unknown = await mcp
    .mintMcpClientCredentialsToken({
      ...options,
      clientSecret: "test-secret",
      serverUrl,
      fetch: fetchFn,
    })
    .catch((error: unknown) => error);
  expect(fetchFn).toHaveBeenCalled();
  expect(error).toBeInstanceOf(mcp.McpAuthRequiredError);
  return error;
}

describe("createMcpClientCredentialsProvider", () => {
  test("AC-1: an empty secret throws the fixed sign-in error", () => {
    expect(() => mcp.createMcpClientCredentialsProvider(options)).toThrow(mcp.McpAuthRequiredError);
    expect(() => mcp.createMcpClientCredentialsProvider(options)).toThrow(
      /^needs sign-in: oauth client secret is empty$/,
    );
  });

  test("returns the SDK client credentials provider", () => {
    expect(
      mcp.createMcpClientCredentialsProvider({ ...options, clientSecret: "test-secret", scope: "read" }),
    ).toBeInstanceOf(ClientCredentialsProvider);
  });
});

describe("mintMcpClientCredentialsToken", () => {
  test("AC-2: an empty secret rejects with a sign-in error", async () => {
    await expect(mcp.mintMcpClientCredentialsToken({ ...options, serverUrl, fetch })).rejects.toBeInstanceOf(
      mcp.McpAuthRequiredError,
    );
  });

  test("AC-3: an empty secret never reaches fetch", async () => {
    const fetchFn = unavailableFetch();
    await expect(mcp.mintMcpClientCredentialsToken({ ...options, serverUrl, fetch: fetchFn })).rejects.toThrow(
      "needs sign-in: oauth client secret is empty",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("AC-12: SDK auth network failure has the fixed refusal message", async () => {
    expect(await networkFailure()).toMatchObject({ message: "needs sign-in: client credentials were refused" });
  });

  test("AC-13: SDK auth failure has no cause, including in context", async () => {
    const error = await networkFailure();
    expect(error).not.toHaveProperty("cause");
    expect(error).toMatchObject({ context: { stage: "mcp" } });
    expect(JSON.stringify(error)).not.toContain("sensitive request values");
    if (error instanceof mcp.McpAuthRequiredError) expect(error.context).not.toHaveProperty("cause");
  });
});
