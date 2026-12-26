import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { runSetupGate } from "@/cli/setup-verify";
import { initLogger, resetLogger } from "@/logger";

describe("runSetupGate", () => {
  beforeEach(() => {
    resetLogger();
    initLogger({ level: "silent" });
  });

  afterEach(() => {
    resetLogger();
  });

  test("returns 0 when no test command is configured", async () => {
    const config = makeNaxConfig({ quality: { commands: {} } });

    const exitCode = await runSetupGate(process.cwd(), config);

    expect(exitCode).toBe(0);
  });

  test("returns the exit code of a passing configured test command", async () => {
    const config = makeNaxConfig({ quality: { commands: { test: "exit 0" } } });

    const exitCode = await runSetupGate(process.cwd(), config);

    expect(exitCode).toBe(0);
  });

  test("returns the exit code of a failing configured test command", async () => {
    const config = makeNaxConfig({ quality: { commands: { test: "exit 7" } } });

    const exitCode = await runSetupGate(process.cwd(), config);

    expect(exitCode).toBe(7);
  });

  test("runs the test command without the names in quality.stripEnvVars", async () => {
    const saved = process.env.EXAMPLE_TOKEN;
    process.env.EXAMPLE_TOKEN = "dummy";
    try {
      const config = makeNaxConfig({
        quality: { commands: { test: 'test -z "$EXAMPLE_TOKEN"' }, stripEnvVars: ["EXAMPLE_TOKEN"] },
      });

      expect(await runSetupGate(process.cwd(), config)).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.EXAMPLE_TOKEN;
      else process.env.EXAMPLE_TOKEN = saved;
    }
  });
});
