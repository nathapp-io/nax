/**
 * The two things RunCommand shows the model: its description and its input
 * schema.
 *
 * Split out of run-command.ts when US-008 added the argv branch's opt-in escape
 * argument: the tool file crossed the 600-line source limit with the schema
 * groups (declared fields, argv fields, the escape's two fields) and the
 * description variants all in one function, and `check:file-sizes` has an empty
 * baseline. The split is by concern, not by convenience — nothing here executes
 * anything, and `run-command.ts` keeps every decision about what runs.
 *
 * `_runCommandToolDeps` moved with the description it feeds, and
 * `run-command.ts` re-exports it: it is a `_*Deps` seam that reaches
 * `./internal` through that module's star export, so its API-snapshot name and
 * the `#src/tools/run-command` specifier tests use both stay valid.
 */
import { SANDBOX_CHECK_GUIDANCE } from "#src/internal/exec-framing";
import type { CommandLauncher } from "../sandbox/index.ts";
import { sandboxSentence, unsandboxedSentence } from "../sandbox/index.ts";
import { describeExecAllowlist } from "./exec-allowlist-text.ts";
import type { CodingTool } from "./registry.ts";
import type { RunCommandExecOptions } from "./run-command.ts";

/**
 * US-006: the platform seam `execSandboxNote` reads to decide whether the
 * description carries the macOS ps note.
 *
 * Kept out of `src/tools/index.ts` on purpose: `src/index.ts` takes named
 * exports from that barrel, so a seam there would reach the package's public
 * `.` entry, where `_` names are forbidden. It DOES reach `./internal`, because
 * `src/internal.ts` star-exports `run-command.ts` — which is exactly where a
 * `_*Deps` seam belongs (nax-only, outside semver), and why adding it needed
 * the one-line api/ snapshot update. Tests reach it through
 * `#src/tools/run-command`.
 */
export const _runCommandToolDeps = {
  platform: (): NodeJS.Platform => process.platform,
};

function execSandboxNote(launcher: CommandLauncher | undefined): string {
  const state = launcher?.state;
  if (state?.kind === "available")
    return ` ${SANDBOX_CHECK_GUIDANCE} An "argv" call runs ${sandboxSentence(state.network, state.sharedTmp !== false, _runCommandToolDeps.platform())}`;
  if (state?.kind === "unavailable") return ` ${unsandboxedSentence(state.reason)}`;
  return "";
}

/**
 * #2935: declared commands go to nax's quality runner (`runDeclaredCommand`), which spawns on the
 * host; the launcher only wraps the argv branch. Said only while a sandbox is running, since with
 * none every tool runs on the host and the sentence would contrast with nothing. Without it, a model
 * that reads NAX_SANDBOXED=1 from Bash concludes every command tool is sandboxed.
 */
const DECLARED_HOST_SENTENCE =
  "A declared command runs on the host, outside the sandbox, the same way nax runs its own quality gates.";

function declaredHostNote(launcher: CommandLauncher | undefined): string {
  return launcher?.state.kind === "available" ? ` ${DECLARED_HOST_SENTENCE}` : "";
}

/**
 * US-008: the one sentence an opted-in session appends to an Exec-capable
 * description. Worded for the argv branch ("the argv", not "the command") so it
 * reads as the argv branch's own argument — the declared branch refuses the
 * flag by name, and a shared sentence would promise a capability half the tool
 * rejects.
 */
const UNSANDBOXED_ARGV_SENTENCE =
  'Set "unsandboxed": true with an "unsandboxedReason" only when the argv needs the network, a local socket, a device or a login file of its own (such as ~/.kube) that the sandbox blocks, never for nax credentials.';

/**
 * US-008: the description with the opt-in sentence appended, or the description
 * unchanged. A separate function for the same reason `withUnsandboxedSentence`
 * is one in bash.ts: the separator is chosen here, so the off-form stays
 * byte-identical to what shipped, and no caller has to end its own sentence
 * with a space to keep the result readable.
 */
function withUnsandboxedArgvSentence(description: string, exec: RunCommandExecOptions): string {
  if (exec.unsandboxedCommands !== true) return description;
  const separator = description.endsWith(" ") ? "" : " ";
  return `${description}${separator}${UNSANDBOXED_ARGV_SENTENCE}`;
}

function execDescription(commandDescriptions: string, exec: RunCommandExecOptions): string {
  const launcher = exec.launcher;
  return withUnsandboxedArgvSentence(
    `Two ways to run something. (1) Run one of this project's declared commands: ${commandDescriptions} — supply "command" and, optionally, "values" for its placeholders. (2) Run an allowlisted external command via "argv" (an array, e.g. ["bun","add","left-pad"]) — no shell, so no quoting and no shell metacharacters; ${describeExecAllowlist(exec.patterns)}. Supply exactly one of "command" or "argv". Background processes in the argv command group are terminated on exit.${declaredHostNote(launcher)}${execSandboxNote(launcher)}`,
    exec,
  );
}

/**
 * `launcher` is the session's launcher for the declared-only variant (no Exec grant), read for
 * the #2935 host sentence alone; the Exec variant reads `exec.launcher`.
 */
export function runCommandDescription(
  commandDescriptions: string,
  exec: RunCommandExecOptions | undefined,
  launcher?: CommandLauncher,
): string {
  if (exec === undefined) {
    return `Run one of this project's declared commands: ${commandDescriptions}. Supply values for its placeholders; you cannot write a command of your own.${declaredHostNote(launcher)}`;
  }
  return execDescription(commandDescriptions, exec);
}

/**
 * US-005: the `values` description for a project whose declared commands DO
 * take `{{files}}`. The path examples are what teach the model the multi-file
 * shapes (one call, not one per file), so they stay verbatim.
 */
const VALUES_WITH_FILES_DESCRIPTION =
  'Values for the command\'s placeholders, e.g. { files: "a.test.ts" }. A path placeholder takes several paths separated by spaces, e.g. { files: "a.test.ts b.test.ts" }, or as an array of paths, e.g. { files: ["test/a.test.ts", "test/b.test.ts"] } -- one call, not one per file.';

/**
 * US-005: and the one for a project where no declared command consumes
 * `{{files}}` -- e.g. `testScoped: "npx turbo test --filter=[HEAD^1]"`. The
 * file examples used to be advertised regardless, so the model sent a value no
 * declared command accepted and `substituteCommandSpec` refused it. Saying
 * "omit values" is the whole truth for such a project.
 */
const VALUES_WITHOUT_PLACEHOLDERS_DESCRIPTION = "None of the declared commands take placeholders: omit values.";

/** The declared branch's two fields, always present. */
function declaredInputProperties(keys: readonly string[], takesFiles: boolean): Record<string, unknown> {
  return {
    command: { type: "string", enum: keys, description: "Which declared command to run" },
    values: {
      type: "object",
      description: takesFiles ? VALUES_WITH_FILES_DESCRIPTION : VALUES_WITHOUT_PLACEHOLDERS_DESCRIPTION,
    },
  };
}

/** The argv branch's two fields, present only when `exec` is available. */
function argvInputProperties(): Record<string, unknown> {
  return {
    argv: {
      type: "array",
      items: { type: "string" },
      description:
        'Argv for an allowlisted external command, e.g. ["bun","add","left-pad"]. No shell: each element is one literal argument. Supply exactly one of "command" or "argv".',
    },
    target: {
      type: "string",
      enum: ["repoRoot", "package"],
      description: 'Working directory for "argv": this package (default) or the repo root.',
    },
  };
}

/**
 * US-008: the escape argument's two fields, only when the session opted in.
 * Neither is `required`: the escape is per call, and a call without it runs
 * exactly as it does today.
 */
function unsandboxedArgvProperties(exec: RunCommandExecOptions): Record<string, unknown> {
  if (exec.unsandboxedCommands !== true) return {};
  return { unsandboxed: { type: "boolean" }, unsandboxedReason: { type: "string" } };
}

/**
 * The tool's input schema. Each of the three conditional groups (declared
 * fields, argv fields, the opt-in escape argument) has one owner here, so
 * `createRunCommandTool` carries no schema branch of its own.
 *
 * With exec available, neither field is unconditionally required — `run()`
 * enforces "exactly one of command or argv" at call time, which a static JSON
 * Schema `required` list cannot express as an either/or.
 */
export function runCommandInputSchema(
  keys: readonly string[],
  exec: RunCommandExecOptions | undefined,
  takesFiles: boolean,
): CodingTool["inputSchema"] {
  return {
    type: "object",
    properties: {
      ...declaredInputProperties(keys, takesFiles),
      ...(exec === undefined ? {} : { ...argvInputProperties(), ...unsandboxedArgvProperties(exec) }),
    },
    ...(exec === undefined ? { required: ["command"] } : {}),
  };
}
