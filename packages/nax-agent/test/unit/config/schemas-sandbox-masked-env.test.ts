import { describe, expect, test } from "bun:test";
import { MaskedEnvEntrySchema, SandboxConfigSchema } from "#src/config/schemas-sandbox";

describe("SandboxConfigSchema maskedEnv", () => {
  test("AC-1 omits credentials when absent", () => {
    expect(SandboxConfigSchema.parse({})).not.toHaveProperty("credentials");
  });

  test("AC-2 accepts a valid entry unchanged", () => {
    const item = { name: "EXAMPLE_API_KEY", injectHosts: ["api.example.com"] };
    const result = SandboxConfigSchema.parse({
      network: { allowedDomains: ["api.example.com"] },
      credentials: { maskedEnv: [item] },
    });
    expect(result.credentials?.maskedEnv).toEqual([item]);
  });

  test("AC-3 requires at least one entry", () => {
    const result = SandboxConfigSchema.safeParse({ credentials: { maskedEnv: [] } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((issue) => issue.path.at(-1) === "maskedEnv")).toBe(true);
  });

  test("AC-4 rejects invalid name syntax", () => {
    const result = SandboxConfigSchema.safeParse({
      credentials: { maskedEnv: [{ name: "1BAD", injectHosts: ["api.example.com"] }] },
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((issue) => issue.path.at(-1) === "name")).toBe(true);
  });

  test.each(["NAX_TOKEN", "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_OPTIONS"])(
    "AC-5–11 rejects reserved name %s",
    (name) => {
      const result = SandboxConfigSchema.safeParse({
        credentials: { maskedEnv: [{ name, injectHosts: ["api.example.com"] }] },
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(
          result.error.issues.some((issue) => issue.message.includes(name.startsWith("NAX_") ? "NAX_" : name)),
        ).toBe(true);
    },
  );

  test("AC-12 rejects duplicate names", () => {
    const result = SandboxConfigSchema.safeParse({
      credentials: {
        maskedEnv: [
          { name: "DUP_KEY", injectHosts: ["a.example.com"] },
          { name: "DUP_KEY", injectHosts: ["b.example.com"] },
        ],
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((issue) => issue.message.includes("DUP_KEY"))).toBe(true);
  });

  test("AC-13 requires injection hosts", () => {
    const result = SandboxConfigSchema.safeParse({ credentials: { maskedEnv: [{ name: "A_KEY", injectHosts: [] }] } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.some((issue) => issue.path.at(-1) === "injectHosts")).toBe(true);
  });

  test.each([
    "https://api.example.com",
    "api.example.com/v1",
    "api.example.com:8443",
    "api example.com",
    "*.example.com",
  ])("AC-14–18 rejects non-bare host %s", (host) => {
    const result = SandboxConfigSchema.safeParse({
      credentials: { maskedEnv: [{ name: "A_KEY", injectHosts: [host] }] },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.some((issue) => issue.message.includes("bare host name"))).toBe(true);
  });

  test("AC-19 restricts hosts to allowedDomains", () => {
    const result = SandboxConfigSchema.safeParse({
      network: { allowedDomains: ["registry.npmjs.org"] },
      credentials: { maskedEnv: [{ name: "A_KEY", injectHosts: ["api.example.com"] }] },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(
        result.error.issues.some(
          (issue) => issue.message.includes("api.example.com") && issue.message.includes("allowedDomains"),
        ),
      ).toBe(true);
  });

  test("AC-20 permits hosts without allowedDomains", () => {
    expect(
      SandboxConfigSchema.safeParse({ credentials: { maskedEnv: [{ name: "A_KEY", injectHosts: ["a.example.com"] }] } })
        .success,
    ).toBe(true);
  });

  test("AC-21 exports a standalone entry schema", () => {
    expect(MaskedEnvEntrySchema.parse({ name: "A_KEY", injectHosts: ["a.example.com"] })).toEqual({
      name: "A_KEY",
      injectHosts: ["a.example.com"],
    });
  });
});
