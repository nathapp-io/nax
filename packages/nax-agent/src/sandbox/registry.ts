/**
 * Process-level sandbox state: one backend (srt's manager is a singleton), one
 * probe result, and the once-per-process log lines (spec 5.7). One nax process
 * serves one project, so one network config per process holds.
 */

import { getSafeLogger } from "#src/infra/index";
import type { SandboxConfig } from "../config/schemas-sandbox.ts";
import { effectiveAllowLocalBinding } from "./network.ts";
import { probeSandbox } from "./probe.ts";
import { createSrtBackend } from "./srt-backend.ts";
import type { ProbeResult, SandboxBackend } from "./types.ts";

export const _sandboxRegistryDeps = {
  createBackend: (network: SandboxConfig["network"], credentials?: SandboxConfig["credentials"]): SandboxBackend =>
    createSrtBackend(network, credentials),
  probe: (backend: SandboxBackend): Promise<ProbeResult> => probeSandbox(backend),
};

let backend: SandboxBackend | undefined;
let probeInFlight: Promise<ProbeResult> | undefined;
let probeAttempts = 0;
let finalProbeResult: ProbeResult | undefined;
let warnedUnavailable = false;

export function sandboxBackendFor(config: SandboxConfig): SandboxBackend {
  backend ??= _sandboxRegistryDeps.createBackend(
    {
      ...config.network,
      allowLocalBinding: effectiveAllowLocalBinding(config.network),
    },
    config.credentials,
  );
  return backend;
}

export function probeSandboxOnce(target: SandboxBackend, storyId = "_sandbox"): Promise<ProbeResult> {
  if (finalProbeResult !== undefined) return Promise.resolve(finalProbeResult);
  if (probeInFlight !== undefined) return probeInFlight;
  probeAttempts += 1;
  const attempt = _sandboxRegistryDeps.probe(target).then(
    (result) => {
      getSafeLogger()?.info("sandbox", "Sandbox probe", {
        storyId,
        backend: target.name,
        available: result.available,
        ...(result.available ? {} : { reason: result.reason }),
      });
      return result;
    },
    (err: unknown) => {
      const reason = `sandbox probe failed: ${err instanceof Error ? err.message : String(err)}`;
      getSafeLogger()?.warn("sandbox", "Sandbox probe threw; treating as unavailable", { storyId, reason });
      return { available: false, reason } satisfies ProbeResult;
    },
  );
  probeInFlight = attempt.then((result) => {
    probeInFlight = undefined;
    if (result.available || probeAttempts >= 3) finalProbeResult = result;
    return result;
  });
  return probeInFlight;
}

export function warnSandboxUnavailableOnce(reason: string, storyId = "_sandbox"): void {
  if (warnedUnavailable) return;
  warnedUnavailable = true;
  getSafeLogger()?.warn("sandbox", "Sandbox unavailable: raw bash is refused; gated/escalate commands run unwrapped", {
    storyId,
    reason,
  });
}

/** Run cleanup. The probe result is kept: the platform does not change. */
export async function resetSandboxBackend(): Promise<void> {
  const current = backend;
  backend = undefined;
  if (current !== undefined) await current.reset();
}

export function _resetSandboxRegistryForTests(): void {
  backend = undefined;
  probeInFlight = undefined;
  probeAttempts = 0;
  finalProbeResult = undefined;
  warnedUnavailable = false;
}
