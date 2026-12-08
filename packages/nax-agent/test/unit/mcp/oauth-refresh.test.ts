import { describe, expect, mock, test } from "bun:test";
import * as mcp from "@nathapp/nax-agent/mcp";

const SERVER_URL = "https://mcp.example.test/mcp";
function input(overrides: Partial<mcp.McpOAuthRefreshInput> = {}): mcp.McpOAuthRefreshInput {
  return {
    serverUrl: SERVER_URL,
    clientName: "host-web",
    entry: {
      url: SERVER_URL,
      clientInformation: { client_id: "client-1" },
      tokens: { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" },
      savedAt: "2026-01-01T00:00:00.000Z",
    },
    fetch,
    ...overrides,
  };
}
function failingFetch() {
  const handler = mock(async (): Promise<Response> => {
    throw new TypeError("network down rt-1");
  });
  return { handler, fetch: Object.assign(handler, { preconnect: fetch.preconnect }) };
}
async function rejection(value: mcp.McpOAuthRefreshInput) {
  const error: unknown = await Promise.resolve()
    .then(() => mcp.refreshMcpOAuthSession(value))
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(mcp.McpAuthRequiredError);
  return error;
}
const invalidInputs = [
  {
    label: "missing refresh_token",
    rejectsAc: 10,
    noFetchAc: 11,
    overrides: { entry: { ...input().entry, tokens: { access_token: "at-1", token_type: "Bearer" } } },
  },
  {
    label: "no tokens",
    rejectsAc: 12,
    noFetchAc: 18,
    overrides: { entry: { url: SERVER_URL, savedAt: "2026-01-01T00:00:00.000Z" } },
  },
  {
    label: "URL mismatch",
    rejectsAc: 13,
    noFetchAc: 17,
    overrides: { entry: { ...input().entry, url: "https://other.example.test/mcp" } },
  },
  {
    label: "client_credentials",
    rejectsAc: 14,
    noFetchAc: 16,
    overrides: { oauth: { grant: "client_credentials" } },
  },
] satisfies Array<{
  label: string;
  rejectsAc: number;
  noFetchAc: number;
  overrides: Partial<mcp.McpOAuthRefreshInput>;
}>;

describe("refresh preflight", () => {
  for (const row of invalidInputs) {
    test(`AC-${row.rejectsAc}: ${row.label} rejects with McpAuthRequiredError`, async () => {
      await rejection(input(row.overrides));
    });
    test(`AC-${row.noFetchAc}: ${row.label} makes no request`, async () => {
      const network = failingFetch();
      const error = await rejection(input({ ...row.overrides, fetch: network.fetch, signInHint: "run x" }));
      expect(error).toMatchObject({ message: "needs sign-in: run x" });
      expect(network.handler).not.toHaveBeenCalled();
    });
  }
  test.each(["", 42, null])("non-empty string refresh token required: %p", async (refresh_token) => {
    const network = failingFetch();
    await rejection(input({ entry: { ...input().entry, tokens: { refresh_token } }, fetch: network.fetch }));
    expect(network.handler).not.toHaveBeenCalled();
  });
});

describe("refresh network refusal", () => {
  test("AC-15: supplied fetch network failures require sign-in without a cause", async () => {
    const network = failingFetch();
    const error = await rejection(input({ fetch: network.fetch }));
    expect(network.handler).toHaveBeenCalled();
    expect(error).not.toHaveProperty("cause");
    expect(error).toMatchObject({ context: { stage: "mcp" } });
    expect(JSON.stringify(error)).not.toContain("rt-1");
  });
  test("AC-19: network failure without hint says needs sign-in", async () => {
    const network = failingFetch();
    expect(await rejection(input({ fetch: network.fetch }))).toMatchObject({ message: "needs sign-in" });
    expect(network.handler).toHaveBeenCalled();
  });
  test("AC-20: network failure with hint says needs sign-in: run x", async () => {
    const network = failingFetch();
    expect(await rejection(input({ fetch: network.fetch, signInHint: "run x" }))).toMatchObject({
      message: "needs sign-in: run x",
    });
    expect(network.handler).toHaveBeenCalled();
  });
});
