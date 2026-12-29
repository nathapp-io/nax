/**
 * The async half of P4's session wiring (spec 5.2, review finding 7).
 *
 * resolveCodingToolSupport is async and awaits this; buildCodingToolSupport is
 * synchronous and on the hot dispatch path, so it only receives the result as
 * data. Nothing here may be called from the sync path.
 */
import { mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import type { MaskedEnvEntry, SandboxConfig } from "#src/config/schemas-sandbox";
import { errorMessage } from "#src/infra/errors";
import { getSafeLogger, NaxError } from "#src/infra/index";
import { defaultSecretSource, type SecretSource } from "#src/native/credentials/secret-source";
import { approvalsPath } from "#src/permissions/index";
import {
  buildSandboxPolicy,
  type CommandLauncher,
  createCommandLauncher,
  DISABLED_SANDBOX_STATE,
  defaultTempRoots,
  listCredentialFiles,
  listGitGuardFiles,
  listNaxEntries,
  probeSandboxOnce,
  rawBashRefusalReason,
  resolveGitLayout,
  runTempRoots,
  type SandboxBackend,
  type SandboxPolicyInput,
  sandboxBackendFor,
  sandboxWriteRoots,
  strayCommonDirTripwire,
  warnSandboxUnavailableOnce,
} from "#src/sandbox/index";
import type { MaskedEnvPlan } from "#src/sandbox/launcher";
import { isLiteralPath } from "#src/sandbox/literal-path";
import { listNestedMandatoryDenies } from "#src/sandbox/nested-mandatory-denies";
import { placeholderLedgerDirForPolicy } from "#src/sandbox/placeholder-ledger";
import type { WebExposurePort } from "#src/session/agent-session-types";
import type { ProtectedPathsPolicy } from "#src/tools/index";
import type { OwnedPathsPolicy } from "#src/tools/owned-paths";

export const _sessionSandboxDeps = {
  backendFor: sandboxBackendFor,
  probe: probeSandboxOnce,
  gitLayout: resolveGitLayout,
  naxEntries: listNaxEntries,
  gitGuardFiles: listGitGuardFiles,
  /** #3038 (Linux): the existing nested mandatory names beneath a root that is not the process cwd. */
  nestedMandatoryDenies: listNestedMandatoryDenies,
  commonDirTripwire: strayCommonDirTripwire,
  credentialFiles: listCredentialFiles,
  sshAgentSocket: (): string | undefined => process.env.SSH_AUTH_SOCK,
  tempRoots: defaultTempRoots,
  homedir,
  platform: (): NodeJS.Platform => process.platform,
  /** US-002 — creates the session temp dir before the policy is built. */
  mkdir: (path: string): Promise<unknown> => mkdir(path, { recursive: true }),
  /** US-002 — the host temp dir, kept injectable so the policy choice is testable. */
  tmpdir: (): string => tmpdir(),
  /** US-002 — the temp roots of one confined run, given its own root. */
  runTempRoots,
  /** US-005 — the secret source a session uses when its caller injects none. */
  secretSource: defaultSecretSource,
};

/**
 * US-005: the masked-variable launcher option for one session — empty when the
 * config carries no `credentials` block.
 *
 * The source is the caller's when given, otherwise the host's configured
 * helper. On win32 every entry is withheld without asking the source: the
 * runtime suspends before it reads the environment there, so no dummy would
 * ever be applied.
 */
async function maskedEnvLaunchOption(
  config: SandboxConfig | undefined,
  secretSource: SecretSource | undefined,
): Promise<{ readonly maskedEnv?: MaskedEnvPlan }> {
  const entries: readonly MaskedEnvEntry[] | undefined = config?.credentials?.maskedEnv;
  if (entries === undefined) return {};
  const source = secretSource ?? (await _sessionSandboxDeps.secretSource());
  return {
    maskedEnv: {
      entries,
      ...(source !== undefined ? { source } : {}),
      ...(_sessionSandboxDeps.platform() === "win32" ? { forcedReason: "unsupported-platform" as const } : {}),
    },
  };
}

/** The temp roots a session's policy grants, and whether they are run-confined. */
interface SessionTempRoots {
  readonly tempRoots: readonly string[];
  readonly confined: boolean;
}

/**
 * US-002: which temp roots a session's policy grants.
 *
 * Shared roots are today's behaviour and the fallback: the opt-out
 * (`allowSharedTmp`), a session with no run root, and a failed directory
 * creation all land there.
 *
 * Confinement needs both `runTmpRoot` and `tmpDir` — the session temp dir the
 * launcher exports as TMPDIR is no more writable than `/tmp` is, so it has to
 * be created here, BEFORE the policy that grants it. A creation failure fails
 * OPEN to the shared roots: a session must never run with a TMPDIR its own
 * sandbox cannot write.
 */
async function sessionTempRoots(args: {
  readonly config: SandboxConfig;
  readonly storyId?: string;
  readonly runTmpRoot?: string;
  readonly tmpDir?: string;
}): Promise<SessionTempRoots> {
  const { runTmpRoot, tmpDir } = args;
  const shared = (): SessionTempRoots => ({ tempRoots: _sessionSandboxDeps.tempRoots(), confined: false });
  if (args.config.filesystem.allowSharedTmp || runTmpRoot === undefined || tmpDir === undefined) return shared();
  try {
    await _sessionSandboxDeps.mkdir(tmpDir);
  } catch (err) {
    getSafeLogger()?.warn("sandbox", "could not create the session temp dir — granting the shared temp roots", {
      storyId: args.storyId ?? "_dispatch",
      tmpDir,
      error: errorMessage(err),
    });
    return shared();
  }
  return {
    tempRoots: _sessionSandboxDeps.runTempRoots({ runTmpRoot, tmpdir: _sessionSandboxDeps.tmpdir() }),
    confined: true,
  };
}

export async function resolveSessionSandbox(args: {
  readonly config: SandboxConfig | undefined;
  readonly root: string;
  readonly outputDir?: string;
  readonly needsLauncher: boolean;
  readonly storyId?: string;
  readonly webExposure?: WebExposurePort;
  /** US-004 — per-session temp directory the launcher creates and exports as TMPDIR/TMP/TEMP. */
  readonly tmpDir?: string;
  /** US-002 — the run's own temp root, present whenever `tmpDir` is (dispatch-supplied). */
  readonly runTmpRoot?: string;
  /** Host-owned paths the policy denies (S1 spec port 6); nax passes `naxProtectedPaths()`. */
  readonly protectedPaths: ProtectedPathsPolicy;
  /** S3-2: host-owned path rules; nax passes naxOwnedPathsPolicy, an embedder EMPTY_OWNED_PATHS_POLICY. */
  readonly ownedPaths: OwnedPathsPolicy;
  /** US-005 — the named-secret source this session masks through; absent uses the host's configured helper. */
  readonly secretSource?: SecretSource;
}): Promise<CommandLauncher> {
  const config = args.config;
  const maskedEnvOption = await maskedEnvLaunchOption(config, args.secretSource);
  if (config === undefined || !config.enabled || !args.needsLauncher) {
    return createCommandLauncher({
      state: DISABLED_SANDBOX_STATE,
      ...(args.tmpDir !== undefined ? { tmpDir: args.tmpDir } : {}),
      ...maskedEnvOption,
    });
  }
  const backend = _sessionSandboxDeps.backendFor(config);
  const probe = await _sessionSandboxDeps.probe(backend, args.storyId);
  if (!probe.available) {
    warnSandboxUnavailableOnce(probe.reason, args.storyId);
    return createCommandLauncher({
      state: { kind: "unavailable", backend: backend.name, reason: probe.reason },
      ...(args.tmpDir !== undefined ? { tmpDir: args.tmpDir } : {}),
      ...maskedEnvOption,
    });
  }
  const git = await _sessionSandboxDeps.gitLayout(args.root);
  // S3 spec 6.2: an absent credentialDir denies nothing -- the lookup itself is skipped.
  const credentialDir = args.protectedPaths.credentialDir;
  const credentialFiles = credentialDir === undefined ? [] : await _sessionSandboxDeps.credentialFiles(credentialDir);
  const approvalsFile = args.outputDir !== undefined ? approvalsPath(args.outputDir) : undefined;
  // Before the policy: the confined roots include the session temp dir itself.
  const { tempRoots, confined } = await sessionTempRoots({
    config,
    storyId: args.storyId,
    runTmpRoot: args.runTmpRoot,
    tmpDir: args.tmpDir,
  });
  const sshAgentSocket = _sessionSandboxDeps.sshAgentSocket();
  if (sshAgentSocket !== undefined && !isLiteralPath(sshAgentSocket)) {
    getSafeLogger()?.warn(
      "sandbox",
      "SSH_AUTH_SOCK holds a glob character; sandboxed commands can reach the SSH agent",
    );
  }
  const policyInputFor = async (root: string, tmpDirInForce: boolean): Promise<SandboxPolicyInput> => {
    // US-005: the placeholder ledger directory, when this host keeps a ledger.
    // Read per build, like every other entry, and omitted entirely when there is
    // none (darwin, or a ledger this process could not create) -- no ledger, no
    // deny. The ledger has already created its 0700 directory by now.
    const placeholderLedgerDir = placeholderLedgerDirForPolicy();
    return {
      root,
      git,
      // Per build, like the .nax entries: a worktree added mid-run gets its denies too.
      gitGuardFiles: await _sessionSandboxDeps.gitGuardFiles(git),
      // #3038: srt scans for nested mandatory names beneath its own cwd only. Linux only:
      // on darwin the same denies are patterns the srt backend adds per command.
      nestedMandatoryDenies:
        _sessionSandboxDeps.platform() === "linux" ? await _sessionSandboxDeps.nestedMandatoryDenies(root) : [],
      // S3 spec 6.2: no project-state dir, no lookup and no project-state denies.
      naxEntries:
        args.protectedPaths.projectStateDir === undefined
          ? []
          : await _sessionSandboxDeps.naxEntries(root, args.protectedPaths.projectStateDir),
      credentialFiles,
      ...(args.protectedPaths.projectStateDir !== undefined
        ? { projectStateDir: args.protectedPaths.projectStateDir }
        : {}),
      ownedPaths: args.ownedPaths,
      ...(approvalsFile !== undefined ? { approvalsFile } : {}),
      ...(sshAgentSocket !== undefined ? { sshAgentSocket } : {}),
      // US-006: a command inside the sandbox must not be able to rewrite the
      // trust store that decides whether repository code runs.
      ...(args.protectedPaths.trustStoreFile !== undefined
        ? { trustStoreFile: args.protectedPaths.trustStoreFile }
        : {}),
      // US-005: a command inside the sandbox must not be able to forge or erase
      // the placeholder ledger the cleanup trusts.
      ...(placeholderLedgerDir !== undefined ? { placeholderLedgerDir } : {}),
      home: _sessionSandboxDeps.homedir(),
      tempRoots,
      // #2301: the RESOLVED confinement, not `config.filesystem.allowSharedTmp`.
      // A session confines only when that opt-out is off, a run root AND a
      // session dir were both supplied, and the dir was actually created.
      // `allowSharedTmp: false` is therefore no evidence of confinement — it also
      // holds when the session dir could not be created and when no run root was
      // supplied, and reading the flag would deny a darwin session that is
      // running on the shared roots.
      //
      // Narrowed by whether THIS command will actually get the session's
      // `TMPDIR`. `createCommandLauncher` recreates the session dir before every
      // run and drops the `export TMPDIR=…` prefix when that creation fails
      // (src/sandbox/launcher.ts), and then srt's own forced `TMPDIR`
      // (`/tmp/claude`, sandbox-utils.js:630) is what the child gets — denying it
      // would leave the session with a TMPDIR its own sandbox refuses to write,
      // the one posture SPEC-tmp-confinement.md:132 rules out.
      confined: confined && tmpDirInForce,
      platform: _sessionSandboxDeps.platform(),
      config,
    };
  };
  const warnLinked = linkedWriteRootWarner(args.storyId);
  const policyFor = async (root: string, tmpDirInForce: boolean) => {
    const input = await policyInputFor(root, tmpDirInForce);
    const policy = buildSandboxPolicy(input);
    warnLinked(sandboxWriteRoots(input).linked);
    return policy;
  };
  // Review #17: literal() refuses a glob character in any policy path, and the
  // probe builds its own policy, so a repo path like `re[x]po` passed the probe
  // and then failed every command. Build the policy once here instead.
  // The old residual (a glob-named feature dir created mid-run failing every
  // command) is gone: listNaxEntries skips glob-named `.nax` entries (nax#2260).
  const policyError = await literalPolicyError(policyFor, args.root, confined);
  if (policyError !== undefined) {
    warnSandboxUnavailableOnce(policyError, args.storyId);
    return createCommandLauncher({
      state: { kind: "unavailable", backend: backend.name, reason: policyError, failClosed: true },
      ...maskedEnvOption,
    });
  }
  const afterWrapped = await _sessionSandboxDeps.commonDirTripwire(git, args.storyId);
  registerExposedNetwork(backend, args.webExposure);
  const network = config.network.allowedDomains ?? "open"; // absent = open (spec S2)
  return createCommandLauncher({
    // `sharedTmp` is present only when confined: absent means the shared temp
    // roots are writable, which is what every pre-US-002 launcher says.
    state: { kind: "available", backend: backend.name, network, ...(confined ? { sharedTmp: false } : {}) },
    backend,
    policyFor,
    userDenyRead: config.filesystem.denyRead,
    ...(afterWrapped !== undefined ? { afterWrapped } : {}),
    ...(args.tmpDir !== undefined ? { tmpDir: args.tmpDir } : {}),
    ...maskedEnvOption,
  });
}

/** Says once per session which write roots were left out, so that the denial a command then meets has a cause. */
function linkedWriteRootWarner(storyId: string | undefined): (linked: readonly string[]) => void {
  let told: ReadonlySet<string> = new Set();
  return (linked) => {
    const paths = linked.filter((path) => !told.has(path));
    if (paths.length === 0) return;
    told = new Set([...told, ...paths]);
    getSafeLogger()?.warn(
      "sandbox",
      "write roots reached through a link were left out: name the folder the link leads to in execution.sandbox.filesystem.allowWrite",
      { storyId: storyId ?? "_dispatch", paths },
    );
  };
}

/** One-way process-wide swap. Failure leaves the session's per-call asks intact. */
function registerExposedNetwork(backend: SandboxBackend, port: WebExposurePort | undefined): void {
  if (backend.updateNetwork === undefined || port?.onExposed === undefined) return;
  port.onExposed(() => {
    const update = async () => {
      const domains = port.exposedNetwork?.();
      if (domains !== undefined) await backend.updateNetwork?.(domains);
    };
    void update().catch((error) => {
      getSafeLogger()?.warn("sandbox", "web exposure network update failed", { error: errorMessage(error) });
    });
  });
}

/** The compile-time policy refusal for `raw` (Task 8), or undefined. */
export function rawRefusalFor(launcher: CommandLauncher | undefined): string | undefined {
  return launcher?.state.kind === "unavailable" ? rawBashRefusalReason(launcher.state.reason) : undefined;
}

/**
 * US-012: whether this session's commands run inside the OS sandbox.
 *
 * True exactly when the launcher's state is `available` — the same reading
 * `rawScreenOptionsFor` and `isTempConfined` take, kept here for the same reason:
 * `buildCodingToolSupport` reads the launcher's state through this module and sits
 * at its complexity baseline. A disabled launcher, an unavailable one and no
 * launcher at all all read as NOT sandboxed, which is what the web-exposure guard
 * asks about: `false` means "outside the filesystem and network fences".
 */
export function isSandboxed(launcher: CommandLauncher | undefined): boolean {
  return launcher?.state.kind === "available";
}

/**
 * US-004: whether the session's sandbox confines temp writes to this run's own
 * temp root.
 *
 * True exactly when the launcher is available AND says `sharedTmp: false` —
 * the only state under which the command guard may skip the classifier for a
 * temp-only command (`src/agents/coding-tool-support.ts` → `tempConfined` →
 * `src/command-safety/guard.ts:185`). An available launcher without
 * `sharedTmp`, an unavailable or disabled one, and no launcher at all all read
 * as NOT confined.
 *
 * That is the RESOLVE-time answer, fixed when the launcher is built, and it is
 * deliberately NOT the answer the policy narrows on. `SandboxPolicyInput.confined`
 * ANDs it with whether the per-command session-dir `mkdir` succeeded
 * (`src/sandbox/launcher.ts:194`), because the `export TMPDIR=…` prefix rides on
 * that same mkdir. So a session whose dir fails to re-create reports `true` here
 * while the policy for that ONE command is the unconflined one, `/tmp/claude`
 * included — which means the guard's temp-only exemption can be claimed for a
 * command that is not in fact confined. Deliberate, and documented on
 * `SandboxPolicyInput.confined` (`src/sandbox/policy-builder.ts:41-64`); do not
 * reconcile the two by making either follow the other.
 */
export function isTempConfined(launcher: CommandLauncher | undefined): boolean {
  return launcher?.state.kind === "available" && launcher.state.sharedTmp === false;
}

/**
 * US-002: the raw-screen options `compileToolPolicy` consumes, derived from the
 * launcher's state.
 *
 * `rawBashRefusal` is exactly what `rawRefusalFor` returns (an unavailable
 * launcher refuses every call). `sandboxWrapped: true` is added for an available
 * launcher: the command really does run inside the OS sandbox, so the raw screen
 * stops refusing a feature PRD the command only READS. A disabled launcher
 * yields neither key.
 */
export function rawScreenOptionsFor(launcher: CommandLauncher | undefined): {
  rawBashRefusal?: string;
  sandboxWrapped?: true;
} {
  if (launcher?.state.kind === "available") return { sandboxWrapped: true };
  const rawBashRefusal = rawRefusalFor(launcher);
  return rawBashRefusal !== undefined ? { rawBashRefusal } : {};
}

/**
 * The compile-time policy refusal for `raw` (Task 8), or undefined.
 *
 * `resolvedConfinement` is the session's RESOLVE-time `confined`, not the
 * per-launch `tmpDirInForce` this signature's second slot normally carries — a
 * superset of it, since a launch can only narrow. That is deliberate: this probe
 * exists to turn a glob refusal from `buildSandboxPolicy` into a session-level
 * refusal, and the entries a narrower confinement differs by (#2301 — srt's
 * `/tmp/claude` grant, present only when NOT confined) are fixed literals with no
 * glob character. Passing the superset therefore exercises the strictest policy
 * without risking a refusal a real launch would never hit.
 */
async function literalPolicyError(
  policyFor: (root: string, tmpDirInForce: boolean) => Promise<unknown>,
  root: string,
  resolvedConfinement: boolean,
): Promise<string | undefined> {
  try {
    await policyFor(root, resolvedConfinement);
    return undefined;
  } catch (err) {
    if (err instanceof NaxError && err.code === "SANDBOX_POLICY_NOT_LITERAL") {
      return `[sandbox] a path in the sandbox policy contains a glob character: ${String(err.context?.path ?? "")}`;
    }
    throw err;
  }
}
