/**
 * The model-authored shell tool (spec §4 US-004).
 *
 * Session-local like `RunCommand`, not a global registry entry: it needs the
 * project's shell and secret-strip list, which are per-config. Created only
 * when the operation DECLARED it (see coding-tool-support.ts) — a tool the
 * global registry held would be callable by an op that never declared it,
 * because `callTool` looks a name up before it consults advertisement.
 *
 * WHERE IT RUNS: `ctx.root`, the hop's permitted root and the same root the
 * policy resolved every path against. Never the runtime's workdir — under `-d`
 * those differ, and that difference is the #1794 defect.
 *
 * WHAT GATES IT: nothing here. The command string reached this function only
 * because `policy.check` already lexed it, matched every segment against the
 * stage's `Bash(...)` rules and containment-checked its paths and redirects
 * (src/tools/policy-bash.ts). This module must never be given a "safe enough"
 * check of its own: two gates in two places drift, and the second one is the
 * one nobody tests. The launcher (P4) changes HOW the command runs -- inside
 * an OS sandbox when enabled -- never WHETHER.
 */

import type { ShellInterceptRequest } from "#src/command-interceptor/index";
import { interceptShell } from "#src/command-interceptor/index";
import { agentOutputOverlay } from "#src/internal/agent-output-env";
import type { ArgvExecResult } from "#src/internal/argv-exec";
import { runArgv } from "#src/internal/argv-exec";
import { cleanupFields, formatExecBody, SANDBOX_CHECK_GUIDANCE } from "#src/internal/exec-framing";
import type { BashApprovalMode } from "../config/bash-approval.ts";
import type { SandboxRecord } from "../sandbox/index.ts";
import { type CommandLauncher, rawBashRefusalReason, sandboxSentence, unsandboxedSentence } from "../sandbox/index.ts";
import {
  type BackgroundCommandPort,
  type BackgroundLaunchOptions,
  runBashWithBackground,
  withBackgroundSentence,
} from "./bash-background.ts";
import type { CodingTool, ToolRunContext } from "./registry.ts";
import { cutToByteCap, READ_CEILING } from "./truncate.ts";
import { BASH_TOOL_NAME } from "./types.ts";

/**
 * Deadline for a Bash spawn — the same ceiling the Exec branch uses
 * (`EXEC_TIMEOUT_MS`, src/tools/run-command-exec.ts). A model-authored command
 * may legitimately be a build or a full test run, and a shorter default would
 * be worked around rather than respected.
 */
export const BASH_TIMEOUT_MS = 300_000;

/** Floor for a caller-requested deadline: below this, a real command cannot
 * even start, and a 0 would disable the deadline entirely. */
const MIN_BASH_TIMEOUT_MS = 1_000;

export const DEFAULT_BASH_SHELL = "/bin/sh";

export interface BashToolOptions {
  readonly background?: BackgroundCommandPort;
  /** Offer the approved, post-exposure full-network escape. */
  readonly fullNetwork?: { isExposed(): boolean };
  /** `quality.shell`. */
  readonly shell?: string;
  /** `quality.stripEnvVars` — secrets removed before the spawn. */
  readonly stripEnvVars?: readonly string[];
  /**
   * US-001: extra environment entries for the command, applied last so they
   * win for the same name over the inherited environment, `stripEnvVars` and
   * the `AGENT=1` overlay. Absent and empty are treated alike.
   */
  readonly commandEnv?: Readonly<Record<string, string>>;
  /** The stage's granted patterns, for the DESCRIPTION only. The policy is the
   * gate; naming the granted forms here is what stops the model spending a
   * turn discovering them by denial. Ignored under `raw` (see
   * `rawDescription` below) -- there is no per-pattern grant to name. */
  readonly patterns?: readonly string[];
  /**
   * ADR-030 mode this description should reflect. Defaults to `gated`, the
   * conservative posture, matching `compileToolPolicy`'s own default so an
   * omitted mode never advertises a capability the policy would not actually
   * grant.
   */
  readonly bashApproval?: BashApprovalMode;
  /**
   * Whether a human can answer an escalated command (ADR-030, amended for P4).
   * Read only under `escalate`; absent or false keeps `gated`'s wording, since
   * a run with no interaction channel denies every ask as `unavailable`.
   */
  readonly humanApproval?: boolean;
  /**
   * P4: how the command runs. Absent = today's direct spawn through
   * `_bashToolDeps.runArgv` (unit tests). Production always passes one --
   * disabled, available or unavailable -- and its state also shapes the
   * description, so the agent always knows whether it is sandboxed.
   */
  readonly launcher?: CommandLauncher;
  /**
   * US-003: whether this session offers the per-call `unsandboxed` argument
   * (`NativeBackendOptions.allowUnsandboxedCommands`, threaded down through
   * `buildSessionToolSupport`). It shapes the ADVERTISEMENT only -- the schema
   * and one description sentence. `run` never reads it: the tool only honours
   * the flag on the call, so a session that did not advertise the argument
   * cannot be steered into running unwrapped by a stray input field.
   */
  readonly unsandboxedCommands?: boolean;
}

/**
 * Injectable spawn seam, mirroring `_argvExecDeps`, plus the platform seam
 * US-006 added: it decides whether a description carries the macOS ps note, and
 * exists so a test can pin both platforms without touching the global
 * `process.platform`.
 */
export const _bashToolDeps = {
  runArgv,
  platform: (): NodeJS.Platform => process.platform,
};

function describeGrants(patterns: readonly string[] | undefined): string {
  const named = (patterns ?? []).filter((pattern) => pattern !== "*");
  if (patterns?.includes("*") === true) return "every command form is granted for this stage";
  if (named.length === 0) return "no command forms are granted for this stage";
  return `granted command forms: ${named.join(", ")}`;
}

const PREFER_STRUCTURED_TOOLS_SENTENCE =
  "PREFER the structured tools when they express the task -- Read, Glob, Grep, Git and RunCommand return " +
  "bounded, parseable output, and Bash exists for what they cannot express. ";

const BACKGROUND_PROCESSES_KILLED_SENTENCE =
  "Unmanaged background processes in the command group are killed when the command exits, even with redirected output. ";

/**
 * `gated`'s description, also used verbatim for `escalate` when no human is
 * reachable -- see the `escalate` branch of `bashToolDescription`.
 */
function gatedDescription(shell: string, patterns: readonly string[] | undefined): string {
  return (
    `Run one shell command string under ${shell}. ${PREFER_STRUCTURED_TOOLS_SENTENCE}` +
    `${describeGrants(patterns)}; anything else is refused. ` +
    "Each segment of a `&&`/`||`/`;`/`|` chain is checked separately, and command substitution ($(...), backticks), " +
    "process substitution, here-documents and `2>&1` are refused outright because they cannot be analysed. " +
    "Paths and redirect targets must stay inside the repository root. " +
    BACKGROUND_PROCESSES_KILLED_SENTENCE
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * `escalate`'s description when a human is reachable (ADR-030, amended
 * 2026-09-23 and again for US-001). It states checkBashCommand's ACTUAL order:
 * the out-of-bounds payload checks and the deny matcher run BEFORE the
 * escalatable sites -- a lexer refusal, a grant miss, and the one payload
 * refusal the gate cannot adjudicate, an option-shaped `cd` -- so an
 * out-of-bounds command never reaches the human; on a refused command those
 * checks cover the lexable prefix -- the part before the unreadable construct
 * -- and an approved command runs as written. Pinned against the policy in
 * coding-tool-bash-escalate-truth.test.ts.
 */
function escalateDescription(shell: string, patterns: readonly string[] | undefined): string {
  return (
    `Run one shell command string under ${shell}. ${PREFER_STRUCTURED_TOOLS_SENTENCE}` +
    `${capitalize(describeGrants(patterns))}. Every command, granted or not, is checked first: paths ` +
    "and redirect targets must stay inside the repository root, and `.git/` access, denied flags, unexpanded " +
    "`$VAR`, glob or brace characters, `~`, a bare `cd`, and a command matching a deny rule are " +
    "refused without asking. For a command using a construct that cannot be analysed (e.g. command or process " +
    "substitution, backticks, here-documents, subshells, `2>&1`, `#` comments, an option-shaped `cd`), these " +
    "checks cover the part before that construct. A command outside the granted forms, or one using a construct " +
    "that cannot be analysed, is not refused: it is sent to a human for approval (unless an identical command " +
    "was already approved and remembered) and, if they allow it, runs exactly as written; it is refused if they " +
    "deny it or do not answer in time, so prefer the granted forms. Each segment of a `&&`/`||`/`;`/`|` chain is " +
    "checked separately. " +
    BACKGROUND_PROCESSES_KILLED_SENTENCE
  );
}

/**
 * `raw`'s description (ADR-030 / F3). Under `raw`, `checkBashCommand` is
 * never consulted at all -- `commandBranch` in policy-command-branch.ts
 * dispatches to `screenRawBashCommand` and returns before it ever reads
 * `denyBy`/`askBy` -- so every clause of `gatedDescription` above is false
 * under this mode, and advertising it would push the model toward the exact
 * workaround (reading whole files instead of piping/grepping them) this ADR
 * exists to stop paying for.
 */
const RAW_UNCONTAINED =
  "The command runs from the repository root, but paths are NOT contained to it: a command may read or write anywhere the nax process " +
  "itself can reach, inside the repository or outside it. ";

function rawDescription(shell: string, containment: string = RAW_UNCONTAINED): string {
  return (
    `Run one shell command string under ${shell}. ${PREFER_STRUCTURED_TOOLS_SENTENCE}` +
    "This stage runs under raw mode (ADR-030): pipes, redirects, command substitution ($(...), backticks), " +
    "process substitution, here-documents and subshells all work here -- nothing is refused for being unparseable, " +
    "and Bash allow/deny/ask rules configured for this stage are NOT consulted. " +
    containment +
    "One refusal is a command the lexer CAN parse that names or redirects into one of the exact file " +
    "paths nax owns -- .nax/config.json, .nax/mono/*/config.json, " +
    ".nax/features/**/prd.json, or the root queue-control files -- change those through nax rather than by " + // nax-feature-dir-allow: prose naming the raw-mode protected-path screen, not a path construction
    "writing them directly. That screen is advisory, not a boundary: it matches exact file paths only, so a " +
    "command using command substitution, a directory target (cp x .nax/), a glob, a nested shell (sh -c '...'), " +
    "tar -C or dd of=, or a symlink alias all skip it; use the sandbox for a boundary. " +
    "A `find` whose start path is `/`, `~` or `$HOME` is refused -- search within the repository instead. " +
    BACKGROUND_PROCESSES_KILLED_SENTENCE
  );
}

/**
 * US-006: no `sandboxSentence` here, deliberately. This variant describes a
 * sandbox that is NOT running, so the darwin ps note -- which explains a
 * refusal an AVAILABLE sandbox makes -- would be a false statement about this
 * machine. The refusal names its own reason and that every call is refused.
 */
function rawUnavailableDescription(shell: string, reason: string): string {
  return (
    `Run one shell command string under ${shell} -- but on this machine ${rawBashRefusalReason(reason)} ` +
    "Under raw mode every call is refused; use the structured tools (Read, Glob, Grep, Git, RunCommand) instead. " +
    BACKGROUND_PROCESSES_KILLED_SENTENCE
  );
}

function bashToolDescription(shell: string, opts: BashToolOptions): string {
  const state = opts.launcher?.state ?? { kind: "disabled" as const };
  // US-006: read ONCE, so every `sandboxSentence` call site in this description
  // agrees on the host's platform.
  const platform = _bashToolDeps.platform();
  if (opts.bashApproval === "raw") {
    if (state.kind === "available")
      return rawDescription(
        shell,
        `${SANDBOX_CHECK_GUIDANCE} The command runs from the repository root ${sandboxSentence(state.network, state.sharedTmp !== false, platform)} `,
      );
    if (state.kind === "unavailable") return rawUnavailableDescription(shell, state.reason);
    return rawDescription(shell);
  }
  // `escalate` describes escalation ONLY when a human is reachable (ADR-030,
  // amended for P4). Reachability is a separate config axis -- is an
  // interaction channel configured? -- resolved at the execution stage and
  // passed in as data. Without one every ask resolves `unavailable` and
  // denies, so the wording stays byte-identical to `gated`'s: promising a
  // human there would be the D13a fail-open shape stated in prose.
  const policyDescription =
    opts.bashApproval === "escalate" && opts.humanApproval === true
      ? escalateDescription(shell, opts.patterns)
      : gatedDescription(shell, opts.patterns);
  if (state.kind === "available") {
    return `${policyDescription} ${SANDBOX_CHECK_GUIDANCE} Commands that pass run ${sandboxSentence(state.network, state.sharedTmp !== false, platform)}`;
  }
  if (state.kind === "unavailable") return `${policyDescription} ${unsandboxedSentence(state.reason)}`;
  return policyDescription;
}

/** What the tool launched, plus the logical argv the ledger records. */
interface BashLaunch extends ArgvExecResult {
  readonly executed: readonly string[];
  readonly sandbox?: SandboxRecord;
}

/** One intercepted call: what the model asked for, and how this run launches it. */
interface BashLaunchRequest {
  readonly command: string;
  readonly shell: string;
  readonly opts: BashToolOptions;
  readonly ctx: ToolRunContext;
  readonly timeoutMs: number;
  /** US-003: the call asked for exactly `unsandboxed: true`, so run it outside the sandbox. */
  readonly unwrapped: boolean;
  readonly backgroundLaunch?: BackgroundLaunchOptions;
  readonly isForeground?: () => boolean;
}

/**
 * US-001: layer `commandEnv` over the agent-output overlay, a later step
 * winning over an earlier one for the same name. Undefined when the combined
 * record has no entry, so the caller passes no `env` key at all; an absent and
 * an empty `commandEnv` produce the same record.
 */
function commandEnvOverlay(
  overlay: Readonly<Record<string, string>> | undefined,
  commandEnv: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (commandEnv === undefined || Object.keys(commandEnv).length === 0) return overlay;
  return { ...(overlay ?? {}), ...commandEnv };
}

/**
 * Intercept, launch, post-process — everything that decides WHICH command ran.
 * `run` keeps only the framing.
 *
 * The interception belongs HERE and not above the tool: `callTool` has already
 * lexed and gated the model's ORIGINAL string against the stage's `Bash(...)`
 * rules, and this is the first point after that verdict. The rewrite is
 * therefore never the string the policy judged, which is exactly why
 * `interceptShell` re-validates the provider's answer rather than trusting it.
 */
async function launchIntercepted({
  command,
  shell,
  opts,
  ctx,
  timeoutMs,
  unwrapped,
  backgroundLaunch,
  isForeground,
}: BashLaunchRequest): Promise<{ launched: BashLaunch; stdout: string }> {
  // The run's interceptor arrives on the context (S1 spec port 7), immutable
  // for this call, so the launch below and `postProcess` see the same object.
  const interceptor = ctx.interceptor;
  const intercepted = await interceptShell(command, ctx.root, interceptor);
  const executed = [shell, "-c", intercepted.command];
  // US-004: opt the child into agent-friendly output. The same rule the
  // quality and verification runners apply, just at the agent-facing spawn
  // site. Marker presence is read from the nax process environment (via
  // `_agentOutputEnvDeps.processEnv`), so an inherited CLAUDECODE/REPL_ID is
  // left to speak for itself, and a stripped AGENT stays stripped. The overlay
  // is a small record layered on top of `process.env` — undefined when there
  // is nothing to add, so the child inherits its parent untouched.
  // US-001: `commandEnv` is set over the overlay, last, so it wins for the
  // same name; the combined record is still one `env` with nothing to add
  // represented by no `env` key at all.
  const agentOverlay = agentOutputOverlay(opts.stripEnvVars ?? []);
  const envOverlay = commandEnvOverlay(agentOverlay, opts.commandEnv);
  const common = {
    cwd: ctx.root,
    timeoutMs,
    stripEnvVars: [...(opts.stripEnvVars ?? [])],
    ...(envOverlay !== undefined ? { env: envOverlay } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...backgroundLaunch,
  };
  const launched: BashLaunch =
    opts.launcher !== undefined
      ? await opts.launcher.run({
          spec: { kind: "shell", shell, command: intercepted.command },
          root: ctx.root,
          ...common,
          // Ordinary sessions preserve the true-only escape shape; networking
          // sessions also send false explicitly while still unexposed.
          // `unsandboxedOffered` is always sent (#2890): it only picks the
          // launcher's next-step sentence and grants nothing.
          ...(opts.fullNetwork !== undefined ? { unwrapped } : unwrapped ? { unwrapped: true } : {}),
          unsandboxedOffered: opts.unsandboxedCommands === true,
        })
      : { ...(await _bashToolDeps.runArgv({ argv: executed, ...common })), executed, sandbox: undefined };
  if (!intercepted.rewritten || (backgroundLaunch !== undefined && isForeground?.() !== true)) {
    return { launched, stdout: launched.stdout };
  }

  // The request describes the command the MODEL wrote — the same shape
  // `interceptShell` sent — so post-processing stays keyed to the original,
  // mirroring the Git site, which passes the original argv.
  const req: ShellInterceptRequest = { kind: "shell", command, cwd: ctx.root, site: "bash" };
  try {
    const processed = interceptor?.postProcess?.(launched.stdout, req)?.output;
    return { launched, stdout: processed ?? launched.stdout };
  } catch {
    // Advisory, like the rewrite-time fail-open: a sick post-processor must not
    // discard the output of a command that actually ran.
    return { launched, stdout: launched.stdout };
  }
}

/**
 * US-003: the one sentence an opted-in session appends to its description, so
 * the model knows the argument exists and what it is for. Absent from every
 * description when the option is off, which keeps those byte-identical.
 */
const UNSANDBOXED_ARGUMENT_SENTENCE =
  'Set "unsandboxed": true with an "unsandboxedReason" only when the command needs the network, a local socket, a device or a login file of its own (such as ~/.kube) that the sandbox blocks, never for nax credentials.';

/**
 * US-003: the description with the opt-in sentence appended.
 *
 * A separate function rather than a final ternary inside `bashToolDescription`
 * so every existing variant keeps its own wording verbatim, and the separator
 * is chosen here: most variants already end on a space, the sandbox-sentence
 * ones do not, and a description must never end on two spaces or none.
 */
function withUnsandboxedSentence(description: string, opts: BashToolOptions): string {
  if (opts.unsandboxedCommands !== true) return description;
  const separator = description.endsWith(" ") ? "" : " ";
  return `${description}${separator}${UNSANDBOXED_ARGUMENT_SENTENCE}`;
}

/** Describe the escape only to sessions that offer it. */
function withFullNetworkSentence(description: string, opts: BashToolOptions): string {
  if (opts.fullNetwork === undefined) return description;
  const separator = description.endsWith(" ") ? "" : " ";
  return `${description}${separator}Set "network": "full" only when the command needs a host outside the package registries and git remotes; the user is asked first, and the command then runs outside the sandbox.`;
}

/**
 * Opt-in argument fields are never required. Without options the schema keeps
 * exactly the three properties it always had.
 */
function bashToolInputSchema(opts: BashToolOptions): CodingTool["inputSchema"] {
  return {
    type: "object",
    properties: {
      command: { type: "string", description: 'The shell command to run, e.g. "bun test src/a.test.ts"' },
      timeoutMs: {
        type: "number",
        description: `Deadline in milliseconds (default and maximum ${BASH_TIMEOUT_MS}).`,
      },
      description: { type: "string", description: "One short line on what this command is for." },
      ...(opts.background !== undefined ? { runInBackground: { type: "boolean" } } : {}),
      ...(opts.fullNetwork !== undefined ? { network: { type: "string", enum: ["full"] } } : {}),
      ...(opts.unsandboxedCommands === true
        ? { unsandboxed: { type: "boolean" }, unsandboxedReason: { type: "string" } }
        : {}),
    },
    required: ["command"],
  };
}

/**
 * Already allowed by the runtime: a post-exposure full-network call uses the same escape.
 *
 * US-002: the RUNTIME's decision wins where it made one — `false` as well as
 * `true`, because a call the runtime assessed while the session was unexposed
 * must not become an escape just because the session read a page while the ask
 * was open. The tool's own option is the fallback for a direct `run` with no
 * runtime in front of it.
 */
function requestsUnwrapped(input: Record<string, unknown>, opts: BashToolOptions, ctx: ToolRunContext): boolean {
  return (
    input.unsandboxed === true ||
    (input.network === "full" && (ctx.fullNetworkUnwrapped ?? opts.fullNetwork?.isExposed() === true))
  );
}

export function createBashTool(opts: BashToolOptions = {}): CodingTool {
  const shell = opts.shell ?? DEFAULT_BASH_SHELL;
  return {
    name: BASH_TOOL_NAME,
    // A non-zero exit from a command the model wrote is its own red/green loop,
    // not a fault worth an operator's attention — the same reason RunCommand
    // sets this.
    routineErrors: true,
    description: withBackgroundSentence(
      withFullNetworkSentence(withUnsandboxedSentence(bashToolDescription(shell, opts), opts), opts),
      opts.background,
    ),
    inputSchema: bashToolInputSchema(opts),
    // `commandField` is what routes this call to the Bash branch of the policy
    // (src/tools/policy-bash.ts). No pathFields: the paths are inside the
    // command string, where only that branch can see them.
    //
    // US-003: `unsandboxedField` is declared unconditionally, so the runtime can
    // see the field whether or not this session advertises it -- the option
    // shapes the schema, never the scope.
    scope: { pathFields: [], commandField: "command", unsandboxedField: "unsandboxed" },

    async run(input, ctx) {
      const command = input.command;
      if (typeof command !== "string" || command.trim() === "") {
        return { content: '"command" must be a non-empty string', isError: true };
      }
      const requested =
        typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : BASH_TIMEOUT_MS;
      const timeoutMs = Math.min(Math.max(Math.trunc(requested), MIN_BASH_TIMEOUT_MS), BASH_TIMEOUT_MS);

      try {
        // US-003: exact `true` only. The tool never consults `opts.unsandboxedCommands`
        // here: whether the argument is ADVERTISED is the option's business, and what a
        // given call asked for is the call's.
        const unwrapped = requestsUnwrapped(input, opts, ctx);
        const request = { command, shell, opts, ctx, timeoutMs, unwrapped };
        const result = await runBashWithBackground({
          port: opts.background,
          runInBackground: input.runInBackground,
          command,
          description: input.description,
          signal: ctx.signal,
          // US-001: the tool call this command runs for, so the host can
          // address the registered foreground call. `undefined` is left to the
          // consumer, which omits the member entirely when unknown.
          callId: ctx.toolCallId,
          launch: (backgroundLaunch, isForeground) => launchIntercepted({ ...request, backgroundLaunch, isForeground }),
        });
        if ("content" in result) return result;
        const { launched, stdout } = result;
        // Same framing ladder as RunCommand (Exec) via the shared
        // `formatExecBody`: an aborted call opens with the cancellation line
        // and surfaces whatever partial output the readers captured before the
        // process group was SIGKILLed (AC14); an orphansKilled call appends the
        // "[nax] background processes ..." footer so the model can tell that a
        // `&`ed process held the pipe and was reaped (AC15). Both are
        // independent of the regular `timed out` / `exit N` framing.
        const body = formatExecBody({ ...launched, stdout }, timeoutMs);
        // The tool's own bound is the I/O ceiling, not the model-facing cap:
        // `maxBytes` shapes what the model is told and belongs to the session's
        // truncation policy (which also spills what it cuts), while this one
        // only keeps a runaway command from being buffered without limit. The
        // full size still rides out on `resultBytesPreTruncation`.
        return {
          content: cutToByteCap(body, ctx.readCeiling ?? READ_CEILING),
          isError: launched.timedOut || launched.exitCode !== 0 || launched.aborted === true,
          // The ledger records what actually ran, not what was requested.
          // `exitCode` is recorded only when nax did not kill the process
          // group: under `timedOut` or `aborted` the code is nax's own kill
          // (128+signal) or the -1 never-spawned sentinel, not the command's.
          // `orphansKilled` still records it -- the shell exited by itself and
          // cleanup targeted only the remaining group members.
          audit: {
            executed: launched.executed,
            ...cleanupFields(launched),
            ...(launched.sandbox !== undefined ? { sandbox: launched.sandbox } : {}),
            ...(!launched.timedOut && launched.aborted !== true ? { exitCode: launched.exitCode } : {}),
          },
          resultBytesPreTruncation: Buffer.byteLength(body, "utf8"),
        };
      } catch (err) {
        // A spawn-time failure (an unresolvable cwd, a missing shell) rejects
        // rather than resolving with an exit code; surfaced as an ordinary tool
        // error so it is indistinguishable from any other refusal above.
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };
}
