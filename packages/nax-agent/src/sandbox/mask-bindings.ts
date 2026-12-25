/**
 * US-003 (B3): who owns a masked variable's sentinel.
 *
 * The runtime's sentinel registry is ONE map for the whole process, keyed by
 * variable name, and re-registering a name rewrites the real value the existing
 * sentinel resolves to. A session can retain its dummy after a command ends, so
 * each name must stay bound to its original credential until the runtime resets
 * its registry. A changed credential is withheld, never rebound onto an issued
 * sentinel.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { SandboxConfig } from "../config/schemas-sandbox.ts";
import type { ResolvedMaskedEnv } from "./types.ts";

/**
 * The credential-policy identity of one masked variable: its host list,
 * order-independent. A wrap whose host list differs from the pinned one would
 * re-register the sentinel with another destination policy.
 */
function maskPolicyKey(injectHosts: readonly string[]): string {
  return [...injectHosts].sort().join("\n");
}

/** What one wrap may hand the runtime. */
export interface MaskClaims {
  /**
   * The variables the synchronous window writes. Every variable of this
   * backend's own policy is here — the window is per-request and leaves nothing
   * behind, so a variable whose registration is refused still takes its turn.
   */
  readonly windowed: readonly ResolvedMaskedEnv[];
  /**
   * The variables the runtime is asked to register: the windowed ones whose
   * name has never been bound to a different credential in this runtime registry.
   */
  readonly registered: readonly ResolvedMaskedEnv[];
}

export interface MaskBindings {
  /** Decide one wrap and pin new bindings for the lifetime of the runtime registry. */
  claim(maskedEnv: readonly ResolvedMaskedEnv[] | undefined): MaskClaims;
  /** The runtime's registry is gone, so the bindings that named its sentinels go too. */
  clear(): void;
}

export function createMaskBindings(credentials?: SandboxConfig["credentials"]): MaskBindings {
  /**
   * The credential policy this backend was configured with, per masked variable
   * name. This backend only ever registers the names and host lists it was built
   * for.
   */
  const pinnedMaskPolicy = new Map<string, string>(
    (credentials?.maskedEnv ?? []).map((entry) => [entry.name, maskPolicyKey(entry.injectHosts)]),
  );
  /**
   * Each name's first credential digest. Neither command completion nor a wrap
   * failure revokes a sentinel already registered by the runtime. Keep the digest
   * until reset has cleared that registry, even if no command is still running.
   */
  const bindings = new Map<string, string>();
  /**
   * Per-instance random key for the digests. The binding remembers WHICH
   * credential a sentinel carries without holding it — the value lives only in
   * the secret source's lease, the environment window and the runtime's registry
   * — and a keyed digest cannot be matched against an off-process hash of a
   * guessed secret.
   */
  const digestKey = randomBytes(32);
  const credentialDigest = (value: string): string => createHmac("sha256", digestKey).update(value).digest("hex");

  return {
    claim(maskedEnv) {
      if (maskedEnv === undefined) return { windowed: [], registered: [] };
      const windowed: ResolvedMaskedEnv[] = [];
      const registered: ResolvedMaskedEnv[] = [];
      for (const entry of maskedEnv) {
        // A variable this backend was not configured for, or one whose host list
        // differs from the pinned policy, is not this backend's to mask at all:
        // it reaches neither the window nor the runtime.
        if (pinnedMaskPolicy.get(entry.name) !== maskPolicyKey(entry.injectHosts)) continue;
        windowed.push(entry);
        const digest = credentialDigest(entry.value);
        const binding = bindings.get(entry.name);
        if (binding === undefined) {
          bindings.set(entry.name, digest);
          registered.push(entry);
        } else if (binding === digest) {
          // The same credential: another command sharing its sentinel leaks nothing.
          registered.push(entry);
        }
      }
      return { windowed, registered };
    },
    clear() {
      bindings.clear();
    },
  };
}
