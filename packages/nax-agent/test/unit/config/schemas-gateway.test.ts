import { describe, expect, test } from "bun:test";
import { DEFAULT_GATEWAY_KEY_ENV, GATEWAY_CREDENTIAL_ID, NativeGatewaySchema } from "#src/config/schemas-gateway";

const base = { url: "https://gateway.example.net" };

describe("NativeGatewaySchema", () => {
  test("accepts the full example object", () => {
    const full = {
      url: "https://gateway.example.net",
      allowInsecureHttp: false,
      providers: ["anthropic", "opencode-go"],
      keyEnv: "NAX_GATEWAY_KEY",
      tagHeader: "x-request-tag",
    };
    expect(NativeGatewaySchema.safeParse(full).success).toBe(true);
  });

  test("exports the constants", () => {
    expect(GATEWAY_CREDENTIAL_ID).toBe("gateway");
    expect(DEFAULT_GATEWAY_KEY_ENV).toBe("NAX_GATEWAY_KEY");
  });

  test.each([
    ["ftp scheme", "ftp://gateway.example.net"],
    ["user name", "https://user@gateway.example.net"],
    ["query string", "https://gateway.example.net/?a=1"],
    ["fragment", "https://gateway.example.net/#x"],
    ["remote plain http without allowInsecureHttp", "http://gateway.example.net"],
  ])("rejects a url with %s", (_n, url) => {
    expect(NativeGatewaySchema.safeParse({ url }).success).toBe(false);
  });

  test("reports remote plain http at path url", () => {
    const r = NativeGatewaySchema.safeParse({ url: "http://gateway.example.net" });
    expect(r.success ? [] : r.error.issues.map((i) => i.path.join("."))).toEqual(["url"]);
  });

  test("accepts remote http with allowInsecureHttp", () => {
    expect(NativeGatewaySchema.safeParse({ url: "http://gateway.example.net", allowInsecureHttp: true }).success).toBe(
      true,
    );
  });

  test.each(["http://localhost:8060", "http://127.0.0.1:8060", "http://[::1]:8060"])(
    "accepts loopback %s without allowInsecureHttp",
    (url) => {
      expect(NativeGatewaySchema.safeParse({ url }).success).toBe(true);
    },
  );

  test("rejects empty providers", () => {
    expect(NativeGatewaySchema.safeParse({ ...base, providers: [] }).success).toBe(false);
  });

  test("rejects keyEnv 1BAD", () => {
    expect(NativeGatewaySchema.safeParse({ ...base, keyEnv: "1BAD" }).success).toBe(false);
  });

  test.each(["bad header", "Authorization", "X-API-Key"])("rejects tagHeader %s", (tagHeader) => {
    expect(NativeGatewaySchema.safeParse({ ...base, tagHeader }).success).toBe(false);
  });

  test("rejects an unknown property", () => {
    expect(NativeGatewaySchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });
});
