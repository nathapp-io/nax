/**
 * How an agent-authored command runs (spec 5.1). Never WHETHER -- that is the
 * policy's call (single-gate rule). Handed only to Bash and RunCommand's Exec
 * branch, so a user-authored command can never be wrapped (D14).
 *
 * Two rules with teeth:
 * - F6: the backend returns argv only; runArgv receives the CALLER's env
 *   overlay and strips from process.env exactly as today.
 * - A wrap that throws is an error. The command never runs unwrapped: what
 *   stops is the command, never the sandbox.
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { errorMessage } from "#src/infra/errors";
import { getSafeLogger, NaxError } from "#src/infra/index";
import { runArgv } from "#src/internal/argv-exec";
import type { SecretSource } from "#src/native/credentials/secret-source";
import type { MaskedEnvEntry } from "../config/schemas-sandbox.ts";
import { quoteArgvForShell } from "./argv-quote.ts";
import { credentialDenial } from "./credential-denial.ts";
import {
  credentialDenialHintLine,
  denialHintLine,
  LIKELY_NETWORK_DENIAL,
  LIKELY_SANDBOX_DENIAL,
  LIKELY_SOCKET_DENIAL,
  networkDenialHintLine,
  SANDBOX_STATUS_LINE,
  socketDenialHintLine,
  unsandboxedNextStepLine,
} from "./messages.ts";
import { notifyCommandStarted } from "./notify-started.ts";
import type {
  CommandLauncher,
  LaunchRequest,
  LaunchResult,
  MaskedEnvOutcome,
  MaskedEnvWithheldReason,
  ResolvedMaskedEnv,
  SandboxBackend,
  SandboxPolicy,
  SandboxRecord,
  SandboxState,
} from "./types.ts";

export const SANDBOXED_ENV = "NAX_SANDBOXED";
export const DISABLED_SANDBOX_STATE: SandboxState = { kind: "disabled" };

/**
 * US-004: the prefix srt writes for a masked variable's per-command dummy
 * (`NAME=fake_value_…` on macOS, `--setenv NAME fake_value_…` on Linux).
 */
export const MASK_DUMMY_PREFIX = "fake_value_";

/**
 * US-004: the masked variables a launcher resolves for each wrapped command.
 *
 * `entries` comes from the session's sandbox credentials config; values are
 * read from `source` per launch, so the plan itself never holds a secret.
 * `forcedReason` withholds every entry without asking the source — US-005 sets
 * it on a platform the runtime does not mask on.
 */
export interface MaskedEnvPlan {
  readonly entries: readonly MaskedEnvEntry[];
  readonly source?: SecretSource;
  readonly forcedReason?: MaskedEnvWithheldReason;
}

export const _launcherDeps = {
  runArgv,
  homedir: (): string => homedir(),
  newCommandId: (): string => randomUUID(),
  mkdir: (path: string): Promise<void> => mkdir(path, { recursive: true }).then(() => undefined),
  /**
   * US-004: the host platform, read for the one place it decides a masking
   * outcome — Windows environment names are case-insensitive, so a masked name
   * must be matched without case there and with it everywhere else.
   */
  platform: (): NodeJS.Platform => process.platform,
};

export interface CommandLauncherOptions {
  readonly state: SandboxState;
  readonly backend?: SandboxBackend;
  /**
   * Build the policy for one command.
   *
   * `tmpDirInForce` says whether THIS command gets the session's own `TMPDIR`
   * override: the launcher declared a `tmpDir` and the per-run `ensureTmpDir`
   * recreated it, so `runWrapped` will apply the `export TMPDIR=…` prefix. It is
   * false when the override is dropped, and srt's own forced `TMPDIR` applies
   * instead — a builder that denies that directory would then hand the session a
   * `TMPDIR` its own sandbox refuses to write (#2301, SPEC-tmp-confinement.md:132).
   *
   * Reported separately from `state` on purpose: `state.sharedTmp === false` is
   * the construction-time answer (did the session RESOLVE as confined) and never
   * changes, while this is re-decided on every run. A session dir that recreates
   * for one run and not the next is confined by the first and not the second.
   */
  readonly policyFor?: (root: string, tmpDirInForce: boolean) => Promise<SandboxPolicy>;
  /** Runs after every wrapped command, before control returns to nax (e.g. a git tripwire, #2198). */
  readonly afterWrapped?: () => Promise<void>;
  /**
   * US-004 — the session's temp directory. Created before every run, then handed
   * to the child as `TMPDIR`/`TMP`/`TEMP` so stray files land under the run's own
   * root instead of the shared `/tmp`.
   */
  readonly tmpDir?: string;
  /**
   * US-004 — the masked variables this launcher resolves per command. Without a
   * plan no launch records `sandbox.maskedEnv` and no environment is altered.
   */
  readonly maskedEnv?: MaskedEnvPlan;
  /** `filesystem.denyRead` as configured: a denial there never gets the escape as its next step. */
  readonly userDenyRead?: readonly string[];
}

/** One plan entry's resolution before the backend has wrapped the command. */
type PlanResolution =
  | { readonly kind: "withheld"; readonly name: string; readonly reason: MaskedEnvWithheldReason }
  | {
      readonly kind: "value";
      readonly name: string;
      readonly value: string;
      readonly injectHosts: readonly string[];
    };

/**
 * US-004: decide each plan entry before the backend wraps, in configured order.
 * The first matching condition of the outcome table wins; the source is asked
 * only when none of the first three rows applies.
 */
async function resolvePlan(plan: MaskedEnvPlan, env: LaunchEnv): Promise<PlanResolution[]> {
  const resolutions: PlanResolution[] = [];
  const source = plan.source;
  for (const entry of plan.entries) {
    if (plan.forcedReason !== undefined) {
      resolutions.push({ kind: "withheld", name: entry.name, reason: plan.forcedReason });
      continue;
    }
    if (env.network === "open") {
      resolutions.push({ kind: "withheld", name: entry.name, reason: "open-network" });
      continue;
    }
    if (source === undefined) {
      resolutions.push({ kind: "withheld", name: entry.name, reason: "no-helper" });
      continue;
    }
    const read = await source.read(entry.name);
    if (read.kind === "declined") {
      resolutions.push({ kind: "withheld", name: entry.name, reason: "declined" });
    } else if (read.kind === "failed") {
      resolutions.push({ kind: "withheld", name: entry.name, reason: "helper-failed" });
    } else {
      resolutions.push({ kind: "value", name: entry.name, value: read.value, injectHosts: entry.injectHosts });
    }
  }
  return resolutions;
}

/** US-004: the resolved variables handed to the backend — never logged or recorded. */
function resolvedMaskedEnv(resolutions: readonly PlanResolution[]): ResolvedMaskedEnv[] {
  const resolved: ResolvedMaskedEnv[] = [];
  for (const resolution of resolutions) {
    if (resolution.kind === "value") {
      resolved.push({ name: resolution.name, value: resolution.value, injectHosts: resolution.injectHosts });
    }
  }
  return resolved;
}

/**
 * US-004 (B5): one wrapper argv element split into the words a POSIX shell would
 * hand the program, with the wrapper's quoting removed.
 *
 * The runtime writes its own dummy assignment as a WORD of the wrapper's command
 * line — `NAME=fake_value_…` on macOS, the `--setenv NAME fake_value_…` triple on
 * Linux — and appends the command to run after it. Reading the line as words,
 * rather than searching its raw text for renderings of the command, is what
 * keeps the command's own text out of the scan at every quoting depth: on Linux
 * the command sits inside a proxy startup script that is quoted, quoted again
 * into the bwrap argument and quoted a third time with them, so no single
 * textual rendering of it can be cut out of the line.
 */
function shellWords(element: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let index = 0;
  while (index < element.length) {
    const char = element.charAt(index);
    if (char === "'") {
      // Single quotes: every byte up to the next `'` is literal, with no escapes.
      const close = element.indexOf("'", index + 1);
      const stop = close === -1 ? element.length : close;
      word += element.slice(index + 1, stop);
      index = stop + 1;
      inWord = true;
      continue;
    }
    if (char === '"') {
      const quoted = readDoubleQuoted(element, index);
      word += quoted.text;
      index = quoted.next;
      inWord = true;
      continue;
    }
    if (char === "\\") {
      word += element.charAt(index + 1);
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
    index += 1;
  }
  if (inWord) words.push(word);
  return words;
}

/** The text of the double-quoted section opened at `open`, and the index just past it. */
function readDoubleQuoted(element: string, open: number): { text: string; next: number } {
  let text = "";
  let index = open + 1;
  while (index < element.length) {
    const char = element.charAt(index);
    if (char === '"') return { text, next: index + 1 };
    if (char === "\\" && index + 1 < element.length) {
      text += element.charAt(index + 1);
      index += 2;
      continue;
    }
    text += char;
    index += 1;
  }
  return { text, next: element.length };
}

/**
 * US-004: whether one returned wrapper argv carries the runtime's own dummy
 * assignment for `name` — the word `NAME=fake_value_…` (macOS, `env NAME=…`) or
 * the word triple `--setenv NAME fake_value_…` (Linux, bwrap). Both are words of
 * the wrapper's own command line, so neither is satisfied by the command's text:
 * that follows them as separate words, and on Linux it is nested inside the one
 * quoted startup-script word. A word that IS the command is skipped for the same
 * reason, and matching a whole word is why a configured `KEY` is never satisfied
 * by another variable's `API_KEY=…`.
 */
function hasDummyAssignment(argv: readonly string[], name: string, command: string): boolean {
  const assignment = `${name}=${MASK_DUMMY_PREFIX}`;
  for (const element of argv) {
    const words = shellWords(element);
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index] ?? "";
      if (word === command) continue;
      if (word.startsWith(assignment)) return true;
      if (word !== "--setenv" || words[index + 1] !== name) continue;
      if ((words[index + 2] ?? "").startsWith(MASK_DUMMY_PREFIX)) return true;
    }
  }
  return false;
}

/** US-004: what became of each plan entry once the backend returned the wrapped argv. */
function outcomesFor(
  resolutions: readonly PlanResolution[],
  argv: readonly string[],
  command: string,
): MaskedEnvOutcome[] {
  return resolutions.map((resolution): MaskedEnvOutcome => {
    if (resolution.kind === "withheld") {
      return { name: resolution.name, status: "withheld", reason: resolution.reason };
    }
    if (hasDummyAssignment(argv, resolution.name, command)) return { name: resolution.name, status: "masked" };
    return { name: resolution.name, status: "withheld", reason: "not-applied" };
  });
}

/** US-004: every entry of a launch that never reached the sandbox wrapper. */
function unsandboxedOutcomes(plan: MaskedEnvPlan): MaskedEnvOutcome[] {
  return plan.entries.map((entry) => ({ name: entry.name, status: "withheld", reason: "not-sandboxed" }));
}

/** US-004: every masked name stays stripped from the launched process's environment. */
function mergeStripEnvVars(stripEnvVars: readonly string[], plan: MaskedEnvPlan | undefined): string[] {
  const names = plan?.entries.map((entry) => entry.name) ?? [];
  return [...new Set([...stripEnvVars, ...names])];
}

/**
 * US-004: one environment name as it is COMPARED for masking. Windows names are
 * case-insensitive, so `Api_Key` is the same variable as `API_KEY` there; every
 * other platform keeps the exact spelling.
 */
function maskingKey(name: string): string {
  return _launcherDeps.platform() === "win32" ? name.toLowerCase() : name;
}

/** US-004: the caller's env overlay with every masked name removed. */
function withoutPlanNames(
  env: Readonly<Record<string, string>> | undefined,
  plan: MaskedEnvPlan | undefined,
): Readonly<Record<string, string>> | undefined {
  if (env === undefined || plan === undefined || plan.entries.length === 0) return env;
  const maskedNames = new Set(plan.entries.map((entry) => maskingKey(entry.name)));
  // `Object.fromEntries` defines each kept entry as an own data property; a
  // plain `kept[key] = value` would invoke the inherited `__proto__` setter
  // and silently drop a variable actually named so.
  return Object.fromEntries(Object.entries(env).filter(([key]) => !maskedNames.has(maskingKey(key))));
}

function logicalArgv(req: LaunchRequest): readonly string[] {
  return req.spec.kind === "shell" ? [req.spec.shell, "-c", req.spec.command] : req.spec.argv;
}

/** POSIX single-quoting: wrap in `'`, turning an embedded `'` into `'\''`. */
function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Every wrapped command carries the marker; srt replaces the child env. */
function tmpEnvPrefix(tmpDir: string | undefined): string {
  if (tmpDir === undefined) return `export ${SANDBOXED_ENV}=1; `;
  const q = shellSingleQuote(tmpDir);
  return `export ${SANDBOXED_ENV}=1 TMPDIR=${q} TMP=${q} TEMP=${q}; `;
}

/** The TMPDIR/TMP/TEMP overlay for an unwrapped run; the request's own env wins per key. */
function withTmpEnv(req: LaunchRequest, tmpDir: string | undefined): Readonly<Record<string, string>> | undefined {
  if (tmpDir === undefined) return req.env;
  return { TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, ...(req.env ?? {}) };
}

async function ensureTmpDir(tmpDir: string): Promise<boolean> {
  try {
    await _launcherDeps.mkdir(tmpDir);
    return true;
  } catch (err) {
    getSafeLogger()?.warn("sandbox", "could not create session temp dir — running without TMPDIR override", {
      tmpDir,
      error: errorMessage(err),
    });
    return false;
  }
}

/**
 * Per-launch environment: the session temp directory (recreated before every
 * run) and whether the policy still grants the shared temp roots.
 */
interface LaunchEnv {
  readonly tmpDir?: string;
  readonly sharedTmp: boolean;
  readonly network: "open" | readonly string[];
  readonly userDenyRead: readonly string[];
}

async function runUnwrapped(
  req: LaunchRequest,
  sandbox: SandboxRecord,
  env: LaunchEnv,
  plan: MaskedEnvPlan | undefined,
): Promise<LaunchResult> {
  const argv = logicalArgv(req);
  const baseOverlay = env.tmpDir !== undefined ? withTmpEnv(req, env.tmpDir) : req.env;
  const overlay = withoutPlanNames(baseOverlay, plan);
  const result = await _launcherDeps.runArgv({
    argv,
    cwd: req.cwd,
    timeoutMs: req.timeoutMs,
    stripEnvVars: mergeStripEnvVars(req.stripEnvVars, plan),
    ...(overlay !== undefined ? { env: overlay } : {}),
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
    ...(req.releaseDeadline !== undefined ? { releaseDeadline: req.releaseDeadline } : {}),
    ...(req.onOutput !== undefined ? { onOutput: req.onOutput } : {}),
  });
  return {
    ...result,
    executed: argv,
    sandbox: plan === undefined ? sandbox : { ...sandbox, maskedEnv: unsandboxedOutcomes(plan) },
  };
}

/**
 * Which hint a denied stderr gets. Network, socket and credential-file refusals
 * are what `unsandboxed` can fix; a write denial (or any other EPERM, `kill 1`
 * among them) is not, so it gets the hint but no next step.
 */
function denialHint(
  stderr: string,
  policy: SandboxPolicy,
  env: LaunchEnv,
  root: string,
): { readonly line: string; readonly escapable: boolean } {
  if (LIKELY_NETWORK_DENIAL.test(stderr)) return { line: networkDenialHintLine(env.network), escapable: true };
  if (LIKELY_SOCKET_DENIAL.test(stderr)) return { line: socketDenialHintLine(), escapable: true };
  const writeHint = denialHintLine(policy.writeRoots, env.sharedTmp);
  const home = _launcherDeps.homedir();
  const credential = credentialDenial({ stderr, home, root, userDenyRead: env.userDenyRead });
  if (credential === undefined) return { line: writeHint, escapable: false };
  const line = credentialDenialHintLine(credential.path);
  // Another denial may be the real failure, and the escape would let that write out.
  return credential.only ? { line, escapable: true } : { line: `${line}\n${writeHint}`, escapable: false };
}

async function runWrapped(
  req: LaunchRequest,
  backend: SandboxBackend,
  policy: SandboxPolicy,
  env: LaunchEnv,
  plan: MaskedEnvPlan | undefined,
): Promise<LaunchResult> {
  const rawCommand = req.spec.kind === "shell" ? req.spec.command : quoteArgvForShell(req.spec.argv);
  // srt replaces the child environment wholesale, so a TMPDIR override cannot
  // ride an `env` overlay — it has to be part of the shell command itself.
  // The prefix always carries NAX_SANDBOXED=1, even without a TMPDIR override.
  // Other overlay keys DO survive: the live suite proves it (`AGENT=1` reaches
  // a wrapped child — see test/integration/sandbox/sandbox-live.test.ts
  // "US-004 — the AGENT=1 overlay reaches a wrapped child"). `executed` below
  // stays the unprefixed logical argv, so the ledger records what the agent
  // wrote, not this shim.
  const command = `${tmpEnvPrefix(env.tmpDir)}${rawCommand}`;
  const shell = req.spec.kind === "shell" ? req.spec.shell : "/bin/sh";
  const commandId = _launcherDeps.newCommandId();
  // US-004: the source is read BEFORE the wrap, because the runtime can only
  // receive the real values through `backend.wrap`'s request.
  const resolutions = plan === undefined ? [] : await resolvePlan(plan, env);
  const maskedEnv = resolvedMaskedEnv(resolutions);
  let argv: readonly string[];
  try {
    argv = await backend.wrap({
      command,
      shell,
      policy,
      cwd: req.cwd,
      root: req.root,
      commandId,
      ...(maskedEnv.length > 0 ? { maskedEnv } : {}),
    });
  } catch (err) {
    throw new NaxError(`[sandbox] could not wrap the command: ${errorMessage(err)}`, "SANDBOX_WRAP_FAILED", {
      stage: "sandbox",
      backend: backend.name,
      commandId,
      cause: err,
    });
  }
  // US-004: whether the runtime really applied its dummy is visible only in the
  // argv it returned; a value whose dummy assignment is absent stays withheld.
  const outcomes = plan === undefined ? undefined : outcomesFor(resolutions, argv, command);
  const overlay = withoutPlanNames(req.env, plan);
  try {
    const result = await _launcherDeps.runArgv({
      argv,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      stripEnvVars: mergeStripEnvVars(req.stripEnvVars, plan),
      ...(overlay !== undefined ? { env: overlay } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
      ...(req.releaseDeadline !== undefined ? { releaseDeadline: req.releaseDeadline } : {}),
      ...(req.onOutput !== undefined ? { onOutput: req.onOutput } : {}),
      // #2986: bwrap creates its placeholders at spawn, so the backend identifies them from here.
      onSpawn: () => notifyCommandStarted(backend, commandId),
    });
    const failed = result.exitCode !== 0;
    const denied = failed && LIKELY_SANDBOX_DENIAL.test(result.stderr);
    const hint = denied ? denialHint(result.stderr, policy, env, req.root) : undefined;
    const violations = backend.annotate(commandId, result.stderr);
    const extra = [
      ...(hint !== undefined ? [hint.line] : []),
      // A failed wrapped command always says where it ran; the next step is
      // added only for a denial the escape can fix (network, local socket, credentials).
      ...(failed ? [SANDBOX_STATUS_LINE] : []),
      ...(hint?.escapable === true ? [unsandboxedNextStepLine(req.unsandboxedOffered === true)] : []),
      ...(violations !== "" ? [violations] : []),
    ];
    return {
      ...result,
      stderr: extra.length > 0 ? `${result.stderr}\n${extra.join("\n")}` : result.stderr,
      executed: logicalArgv(req),
      sandbox: {
        backend: backend.name,
        wrapped: true,
        argv,
        ...(denied ? { denialHint: true as const } : {}),
        ...(outcomes !== undefined ? { maskedEnv: outcomes } : {}),
      },
    };
  } finally {
    backend.commandFinished(commandId);
  }
}

export function createCommandLauncher(opts: CommandLauncherOptions): CommandLauncher {
  const { state } = opts;
  const plan = opts.maskedEnv;
  const env: LaunchEnv = {
    tmpDir: opts.tmpDir,
    // A confined session's denial hint points at $TMPDIR instead of /tmp; a
    // shared-temp session's hint must not contradict the policy it runs under.
    sharedTmp: state.kind !== "available" || state.sharedTmp !== false,
    network: state.kind === "available" ? state.network : "open",
    userDenyRead: opts.userDenyRead ?? [],
  };
  /** US-004: names already warned about on this launcher. */
  const warnedMaskedNames = new Set<string>();

  /**
   * US-004: the first withheld outcome for a name on this launcher logs one
   * warning naming the variable and why, never its value; later ones are silent.
   */
  function warnWithheld(maskedEnv: readonly MaskedEnvOutcome[] | undefined): void {
    if (maskedEnv === undefined) return;
    for (const outcome of maskedEnv) {
      if (outcome.status !== "withheld" || warnedMaskedNames.has(outcome.name)) continue;
      warnedMaskedNames.add(outcome.name);
      getSafeLogger()?.warn("sandbox", "masked environment variable withheld from the command", {
        name: outcome.name,
        reason: outcome.reason,
      });
    }
  }

  async function launch(req: LaunchRequest): Promise<LaunchResult> {
    const tmpDir = env.tmpDir !== undefined && (await ensureTmpDir(env.tmpDir)) ? env.tmpDir : undefined;
    if (req.unwrapped === true) {
      return runUnwrapped(req, { backend: "none", wrapped: false, reason: "requested" }, { ...env, tmpDir }, plan);
    }
    if (state.kind === "disabled") {
      return runUnwrapped(req, { backend: "none", wrapped: false }, { ...env, tmpDir }, plan);
    }
    if (state.kind === "unavailable") {
      if (state.failClosed === true) {
        throw new NaxError(
          `[sandbox] refusing to run the command outside the sandbox: ${state.reason}`,
          "SANDBOX_POLICY_NOT_LITERAL",
          { stage: "sandbox", backend: state.backend },
        );
      }
      return runUnwrapped(
        req,
        { backend: state.backend, wrapped: false, reason: state.reason },
        { ...env, tmpDir },
        plan,
      );
    }
    if (opts.backend === undefined || opts.policyFor === undefined) {
      throw new NaxError("[sandbox] an available launcher needs a backend and a policy", "SANDBOX_NOT_CONFIGURED", {
        stage: "sandbox",
      });
    }
    try {
      // `runWrapped` is handed this same `tmpDir` and applies the
      // `export TMPDIR=…` prefix only when it is defined, so `tmpDir !== undefined`
      // is exactly the "the override is in force for this command" fact.
      return await runWrapped(
        req,
        opts.backend,
        await opts.policyFor(req.root, tmpDir !== undefined),
        { ...env, tmpDir },
        plan,
      );
    } finally {
      await opts.afterWrapped?.();
    }
  }

  return {
    state,
    async run(req) {
      const result = await launch(req);
      warnWithheld(result.sandbox.maskedEnv);
      return result;
    },
    // nax#2500: `false` keeps /tmp/claude writable; Claude's own srt forces that TMPDIR.
    ...(opts.policyFor !== undefined
      ? { policyAt: (root: string) => (opts.policyFor as NonNullable<typeof opts.policyFor>)(root, false) }
      : {}),
  };
}
