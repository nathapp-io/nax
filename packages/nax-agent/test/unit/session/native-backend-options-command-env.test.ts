import { describe, expect, test } from "bun:test";
import { createAgentSession } from "@nathapp/nax-agent";
import { nativeBackend } from "#src/session/native-backend";
import { nativeProfileRules, parseNativeBackendOptions } from "#src/session/native-backend-options";
import { MODEL, sessionOptions } from "#test/helpers/agent-session";
import { assertNaxError } from "#test/helpers/index";

function errorOf(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    assertNaxError(error);
    return error;
  }
  throw new Error("expected options to be rejected");
}

describe("native backend command environment options", () => {
  test("accepts valid options and preserves the caller's raw object", () => {
    const input = { model: "openai/x", commandEnv: { EXAMPLE_REGION: "eu-west-1" }, stripEnvVars: ["HOST_ONLY_TOKEN"] };
    expect(parseNativeBackendOptions(input).raw).toBe(input);
  });
  test("accepts empty values and an empty string", () => {
    expect(() => parseNativeBackendOptions({ model: "openai/x", commandEnv: {}, stripEnvVars: [] })).not.toThrow();
    expect(() => parseNativeBackendOptions({ model: "openai/x", commandEnv: { EXAMPLE_REGION: "" } })).not.toThrow();
  });
  test("rejects invalid commandEnv names with named, safe errors", () => {
    for (const name of ["1BAD", "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_OPTIONS", "NAX_EXAMPLE"]) {
      const error = errorOf(() =>
        parseNativeBackendOptions({ model: "openai/x", commandEnv: { [name]: "secret-value" } }),
      );
      expect(error.code).toBe("AGENT_SESSION_INVALID_OPTIONS");
      expect(error.message).toContain(name);
      expect(error.message).not.toContain("secret-value");
      expect(JSON.stringify(error.context)).not.toContain("secret-value");
    }
  });
  test("rejects non-string values and invalid strip names with option path", () => {
    for (const value of [5, null, false, undefined, ["secret-value"], { token: "secret-value" }]) {
      const error = errorOf(() =>
        parseNativeBackendOptions({ model: "openai/x", commandEnv: { EXAMPLE_REGION: value } }),
      );
      expect(error.code).toBe("AGENT_SESSION_INVALID_OPTIONS");
      expect(error.message).toContain("commandEnv");
      expect(error.message).toContain("EXAMPLE_REGION");
      expect(error.context?.path).toBe("backend.commandEnv.EXAMPLE_REGION");
      expect(error.message).not.toContain("secret-value");
      expect(JSON.stringify(error.context)).not.toContain("secret-value");
      expect(error.message).not.toContain("5");
      expect(JSON.stringify(error.context)).not.toContain("5");
    }
    const error = errorOf(() => parseNativeBackendOptions({ model: "openai/x", stripEnvVars: ["BAD NAME"] }));
    expect(error.message).toContain("BAD NAME");
    expect(String(error.context?.path).startsWith("backend.stripEnvVars")).toBe(true);
  });
  test("rejects command/strip conflicts and masked environment collisions", () => {
    expect(
      errorOf(() =>
        parseNativeBackendOptions({
          model: "openai/x",
          commandEnv: { EXAMPLE_REGION: "x" },
          stripEnvVars: ["EXAMPLE_REGION"],
        }),
      ).message,
    ).toContain("EXAMPLE_REGION");
    expect(
      errorOf(() =>
        parseNativeBackendOptions({
          model: "openai/x",
          commandEnv: { EXAMPLE_API_KEY: "x" },
          sandbox: { credentials: { maskedEnv: [{ name: "EXAMPLE_API_KEY", injectHosts: ["example.com"] }] } },
        }),
      ).message,
    ).toContain("maskedEnv");
  });
  test("AC-24 rejects commandEnv on read profile before opening", async () => {
    await expect(
      createAgentSession(
        sessionOptions({
          profile: "read",
          backend: nativeBackend({ model: MODEL, commandEnv: { EXAMPLE_REGION: "eu-west-1" } }),
        }),
      ),
    ).rejects.toMatchObject({ code: "AGENT_SESSION_INVALID_OPTIONS" });
  });
  test("limits options to tool profiles, based on presence", () => {
    const commandEnvs: Readonly<Record<string, string>>[] = [{ EXAMPLE_REGION: "eu-west-1" }, {}];
    for (const commandEnv of commandEnvs) {
      const error = errorOf(() => nativeProfileRules("read", { model: "openai/x", commandEnv }));
      expect(error.context?.path).toBe("backend.commandEnv");
    }
    const error = errorOf(() => nativeProfileRules("none", { model: "openai/x", stripEnvVars: ["HOST_ONLY_TOKEN"] }));
    expect(error.context?.path).toBe("backend.stripEnvVars");
    expect(() => nativeProfileRules("review", { model: "openai/x", commandEnv: {}, stripEnvVars: [] })).not.toThrow();
  });
});
