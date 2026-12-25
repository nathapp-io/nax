/**
 * US-003 (B3): who owns a masked variable's sentinel.
 *
 * The runtime's sentinel registry is ONE map for the whole process, keyed by
 * variable name, and re-registering a name rewrites the real value the existing
 * sentinel resolves to. So a backend may not hand the runtime a variable merely
 * because the name is configured: a second session with the same name and the
 * same hosts but another credential would silently change what an earlier,
 * still-running command's dummy authorises. This module is that decision — a
 * small process-wide lease table the backend consults per wrap and releases when
 * the command ends.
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

/** One masked name's live binding: a digest of its credential and the commands using it. */
interface MaskBinding {
  readonly digest: string;
  readonly commands: Set<string>;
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
   * name is not currently bound to another credential by a live command.
   */
  readonly registered: readonly ResolvedMaskedEnv[];
}

export interface MaskBindings {
  /** Decide one wrap and take its leases, for as long as its command id is live. */
  claim(maskedEnv: readonly ResolvedMaskedEnv[] | undefined, commandId: string): MaskClaims;
  /** One command is over; the last command of a binding releases it. */
  release(commandId: string | undefined): void;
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
   * Which credential each masked name's sentinel currently carries, and the
   * commands that may still be running under it. A name is bound to one
   * credential at a time (by digest, never by value) while any command that used
   * it is alive: until then a different credential is not registered, so the
   * earlier command's dummy can only ever resolve to the credential it was
   * registered with. Once the last such command finishes the binding is dropped,
   * and the runtime's own idempotency is free to rebind the name to a rotated
   * credential.
   */
  const bindings = new Map<string, MaskBinding>();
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
    claim(maskedEnv, commandId) {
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
          bindings.set(entry.name, { digest, commands: new Set([commandId]) });
          registered.push(entry);
        } else if (binding.digest === digest) {
          // The same credential: a second command sharing its sentinel leaks nothing.
          binding.commands.add(commandId);
          registered.push(entry);
        }
      }
      return { windowed, registered };
    },
    release(commandId) {
      // An undefined command id names no command: the binding is kept, which
      // withholds rather than rebinds.
      if (commandId === undefined) return;
      for (const [name, binding] of bindings) {
        binding.commands.delete(commandId);
        if (binding.commands.size === 0) bindings.delete(name);
      }
    },
    clear() {
      bindings.clear();
    },
  };
}
