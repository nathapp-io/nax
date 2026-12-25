/**
 * Types for the OS sandbox around agent-authored commands (P4).
 *
 * Every path in a SandboxPolicy is absolute, literal and realpath-resolved:
 * srt on Linux silently DROPS any denyWrite entry containing a glob
 * (spec F1), and resolves only paths that already exist (spec 12, finding 3).
 */
import type { ArgvExecResult } from "#src/internal/argv-exec";

export type SandboxBackendName = "srt";

export interface SandboxNetworkPolicy {
  /** Absent = unrestricted. */
  readonly allowedDomains?: readonly string[];
  /**
   * US-002: srt may let a command bind to -- and reach -- loopback ports, so a
   * DB-backed test run sees a local server that is up (#2538).
   *
   * The config default is resolved by `effectiveAllowLocalBinding` before
   * policy construction. `true` only. srt's own default is off, so absent and `false` are the same
   * thing to it, and a policy that cannot express "off" cannot contradict the
   * config it was built from.
   */
  readonly allowLocalBinding?: true;
}

export interface SandboxPolicy {
  readonly writeRoots: readonly string[];
  readonly denyWrite: readonly string[];
  readonly denyRead: readonly string[];
  readonly network: SandboxNetworkPolicy;
}

/**
 * nax#2500: the sandbox an embedder hands a backend that runs its own shell
 * (ACP Claude). Absent = sandbox disabled by config. `unavailable` = enabled but
 * unusable on this host; the backend must refuse rather than run unsandboxed.
 */
export type SessionSandbox =
  | {
      readonly kind: "policy";
      readonly policy: SandboxPolicy;
      /** Absolute path of the session's single writable output. */
      readonly writeExemption?: string;
    }
  | { readonly kind: "unavailable"; readonly reason: string };

export type ProbeResult = { readonly available: true } | { readonly available: false; readonly reason: string };

export interface SandboxWrapRequest {
  readonly command: string;
  readonly shell: string;
  readonly policy: SandboxPolicy;
  readonly cwd: string;
  /**
   * #3038: the session root the policy was built for. Optional: it is only used to
   * give a root that is not the process cwd its git excludes (Linux placeholders).
   */
  readonly root?: string;
  readonly commandId: string;
  /**
   * US-003: the variables this command may use a mask for. The backend hands the
   * values to the runtime, which substitutes them at the listed hosts only. Never
   * logged and never recorded: `SandboxRecord.maskedEnv` carries the outcome alone.
   */
  readonly maskedEnv?: readonly ResolvedMaskedEnv[];
}

/**
 * US-003: one masked variable resolved for one command — the name, the real value
 * the runtime masks, and the hosts the runtime may substitute it for.
 */
export interface ResolvedMaskedEnv {
  readonly name: string;
  readonly value: string;
  readonly injectHosts: readonly string[];
}

/**
 * US-003: why a configured masked variable did not reach the command. Each value
 * names the condition that withheld it, so the launcher can log one warning and
 * record it without the value.
 */
export type MaskedEnvWithheldReason =
  | "open-network"
  | "no-helper"
  | "declined"
  | "helper-failed"
  | "not-sandboxed"
  | "not-applied"
  | "unsupported-platform";

/** US-003: what became of one masked variable on one command. Never carries a value. */
export interface MaskedEnvOutcome {
  readonly name: string;
  readonly status: "masked" | "withheld";
  readonly reason?: MaskedEnvWithheldReason;
}

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  isSupportedPlatform(): Promise<boolean>;
  /** Replace the process-wide network allowlist for running and future commands. */
  updateNetwork?(allowedDomains: readonly string[]): Promise<void>;
  /** Argv ONLY. The backend's env never crosses this boundary (spec F6). */
  wrap(req: SandboxWrapRequest): Promise<readonly string[]>;
  /** Extra violation text for this command, or "" when there is none. */
  annotate(commandId: string, stderr: string): string;
  /**
   * Called once, right after a wrapped command's process has spawned (#2986). Linux
   * bwrap creates its mount-point placeholders at spawn, so this is the first moment
   * the backend can identify them. Best effort and non-blocking; absent on a backend
   * with nothing to do.
   */
  commandStarted?(commandId?: string): void;
  /**
   * Called once per finished wrapped command (in-flight bookkeeping), whether or not
   * it ever started. Pass the same `commandId` given to `wrap` and `commandStarted`
   * so a command that never spawned cannot end another command's bookkeeping.
   */
  commandFinished(commandId?: string): void;
  reset(): Promise<void>;
}

export type SandboxState =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "available";
      readonly backend: SandboxBackendName;
      readonly network: "open" | readonly string[];
      /**
       * US-002: `false` when temp writes are confined to this run's own temp
       * root. Absent means the shared temp roots are writable (today's
       * behaviour), so every pre-US-002 construction of this variant holds.
       */
      readonly sharedTmp?: boolean;
    }
  | {
      readonly kind: "unavailable";
      readonly backend: SandboxBackendName;
      readonly reason: string;
      /**
       * US-006: set only when the policy could not be built (a nax fault, not a
       * missing host capability). The launcher then refuses every request that
       * is not `unwrapped: true`; every other reader still sees "unavailable".
       */
      readonly failClosed?: true;
    };

export interface SandboxRecord {
  readonly backend: SandboxBackendName | "none";
  readonly wrapped: boolean;
  readonly reason?: string;
  readonly denialHint?: true;
  /**
   * Wrapped calls only: the argv the sandbox backend returned and runArgv
   * executed. Absent when nothing was wrapped, where `executed` is already
   * what ran. Never a substitute for `executed`, which stays the logical argv.
   */
  readonly argv?: readonly string[];
  /**
   * US-003: what became of each configured masked variable on this launch. Carries
   * the outcome only — never a value.
   */
  readonly maskedEnv?: readonly MaskedEnvOutcome[];
}

export type LaunchSpec =
  | { readonly kind: "shell"; readonly shell: string; readonly command: string }
  | { readonly kind: "argv"; readonly argv: readonly string[] };

export interface LaunchRequest {
  readonly spec: LaunchSpec;
  /** The policy root (`ctx.root`); write roots derive from it. */
  readonly root: string;
  /** Where the command starts; the PACKAGE dir for an Exec `target: "package"` call. */
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stripEnvVars: readonly string[];
  /** The CALLER's own overlay (Exec's Yarn no-scripts env). Never the backend's. */
  readonly env?: Readonly<Record<string, string>>;
  /** Explicitly run this command outside the sandbox without changing launcher state. */
  readonly unwrapped?: boolean;
  /**
   * The session advertises `unsandboxed` to the model. Selects the next-step
   * sentence on a failed wrapped command; it grants nothing (the runtime's
   * ask is still the only gate).
   */
  readonly unsandboxedOffered?: boolean;
  /** Aborts the run: forwarded to runArgv, which SIGKILLs the process group. US-001. */
  readonly signal?: AbortSignal;
  /** Releases the deadline without cancelling the run. Forwarded to runArgv. */
  readonly releaseDeadline?: AbortSignal;
  /** Best-effort per-chunk observer, forwarded before bounded output capture. */
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
}

export interface LaunchResult extends ArgvExecResult {
  /** The logical argv (what the tool asked to run), not the sandbox wrapper argv. */
  readonly executed: readonly string[];
  readonly sandbox: SandboxRecord;
}

export interface CommandLauncher {
  readonly state: SandboxState;
  run(req: LaunchRequest): Promise<LaunchResult>;
  /** nax#2500: the policy this launcher would apply at `root`, without the session TMPDIR. Present when available. */
  policyAt?(root: string): Promise<SandboxPolicy>;
}
