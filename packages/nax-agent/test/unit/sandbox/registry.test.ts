import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import {
  _resetSandboxRegistryForTests,
  _sandboxRegistryDeps,
  probeSandboxOnce,
  resetSandboxBackend,
  sandboxBackendFor,
} from "#src/sandbox/index";
import { makeFakeSandboxBackend, withDepsRestore } from "#test/helpers/index";

describe("sandbox registry", () => {
  withDepsRestore(_sandboxRegistryDeps);
  afterEach(() => _resetSandboxRegistryForTests());

  test.each<{ name: string; network: SandboxConfig["network"]; expected: SandboxConfig["network"] }>([
    {
      name: "AC-9 allow-list defaults on",
      network: { allowedDomains: ["x.test"] },
      expected: { allowedDomains: ["x.test"], allowLocalBinding: true },
    },
    {
      name: "AC-10 explicit false wins",
      network: { allowedDomains: ["x.test"], allowLocalBinding: false },
      expected: { allowedDomains: ["x.test"], allowLocalBinding: false },
    },
    {
      name: "AC-11 default network is off",
      network: DEFAULT_SANDBOX_CONFIG.network,
      expected: { allowLocalBinding: false },
    },
  ])("$name", ({ network, expected }) => {
    const seen: unknown[] = [];
    _sandboxRegistryDeps.createBackend = (resolved) => {
      seen.push(resolved);
      return makeFakeSandboxBackend();
    };
    sandboxBackendFor({ ...DEFAULT_SANDBOX_CONFIG, network });
    expect(seen).toEqual([expected]);
  });

  test("AC-1: the credentials section reaches createBackend as its second argument", () => {
    const credentials = { maskedEnv: [{ name: "EXAMPLE_API_KEY", injectHosts: ["api.example.com"] }] };
    const seen: { network: SandboxConfig["network"]; credentials: SandboxConfig["credentials"] }[] = [];
    _sandboxRegistryDeps.createBackend = (network, passed) => {
      seen.push({ network, credentials: passed });
      return makeFakeSandboxBackend();
    };
    sandboxBackendFor({ ...DEFAULT_SANDBOX_CONFIG, network: { allowedDomains: ["api.example.com"] }, credentials });
    expect(seen).toEqual([{ network: { allowedDomains: ["api.example.com"], allowLocalBinding: true }, credentials }]);
  });

  test("AC-1 boundary: a config with no credentials section passes undefined", () => {
    const seen: SandboxConfig["credentials"][] = [];
    _sandboxRegistryDeps.createBackend = (_network, credentials) => {
      seen.push(credentials);
      return makeFakeSandboxBackend();
    };
    sandboxBackendFor(DEFAULT_SANDBOX_CONFIG);
    expect(seen).toEqual([undefined]);
  });

  test("one backend per process", () => {
    let created = 0;
    _sandboxRegistryDeps.createBackend = () => {
      created += 1;
      return makeFakeSandboxBackend();
    };
    sandboxBackendFor(DEFAULT_SANDBOX_CONFIG);
    sandboxBackendFor(DEFAULT_SANDBOX_CONFIG);
    expect(created).toBe(1);
  });

  test("retries unavailable probes and caches the first available result", async () => {
    let probes = 0;
    _sandboxRegistryDeps.probe = async () => {
      probes += 1;
      return probes === 1 ? { available: false, reason: "first" } : { available: true };
    };
    const b = makeFakeSandboxBackend();
    expect(await probeSandboxOnce(b)).toEqual({ available: false, reason: "first" });
    expect(await probeSandboxOnce(b)).toEqual({ available: true });
    expect(await probeSandboxOnce(b)).toEqual({ available: true });
    expect(probes).toBe(2);
  });

  test("exhaustion preserves the third unavailable result across reset", async () => {
    let probes = 0;
    _sandboxRegistryDeps.probe = async () => {
      probes += 1;
      return { available: false, reason: `attempt ${probes}` };
    };
    const b = makeFakeSandboxBackend();
    await probeSandboxOnce(b);
    await probeSandboxOnce(b);
    await probeSandboxOnce(b);
    expect(await probeSandboxOnce(b)).toEqual({ available: false, reason: "attempt 3" });
    await resetSandboxBackend();
    expect(await probeSandboxOnce(b)).toEqual({ available: false, reason: "attempt 3" });
    expect(probes).toBe(3);
  });

  test("concurrent probe callers share one attempt", async () => {
    let finish: ((result: { available: false; reason: string }) => void) | undefined;
    let probes = 0;
    _sandboxRegistryDeps.probe = () => {
      probes += 1;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const b = makeFakeSandboxBackend();
    const first = probeSandboxOnce(b);
    const second = probeSandboxOnce(b);
    finish?.({ available: false, reason: "wait" });
    expect(await first).toEqual(await second);
    expect(probes).toBe(1);
  });

  test("reset drops the backend (reset() called) but keeps the probe result", async () => {
    let resets = 0;
    const fake = {
      ...makeFakeSandboxBackend(),
      reset: async () => {
        resets += 1;
      },
    };
    _sandboxRegistryDeps.createBackend = () => fake;
    let probes = 0;
    _sandboxRegistryDeps.probe = async () => {
      probes += 1;
      return { available: true };
    };
    await probeSandboxOnce(sandboxBackendFor(DEFAULT_SANDBOX_CONFIG));
    await resetSandboxBackend();
    expect(resets).toBe(1);
    await probeSandboxOnce(sandboxBackendFor(DEFAULT_SANDBOX_CONFIG));
    expect(probes).toBe(1);
  });

  test("a throwing probe counts as an unavailable attempt", async () => {
    let probes = 0;
    _sandboxRegistryDeps.probe = () => {
      probes += 1;
      return Promise.reject(new Error("boom"));
    };
    const b = makeFakeSandboxBackend();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await probeSandboxOnce(b)).toEqual({ available: false, reason: "sandbox probe failed: boom" });
    }
    expect(await probeSandboxOnce(b)).toEqual({ available: false, reason: "sandbox probe failed: boom" });
    expect(probes).toBe(3);
  });
});
