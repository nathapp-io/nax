/** Per-session command sandbox planning. Agent processes themselves remain on the host. */
import { readlink, realpath, symlink } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { AgentSessionProfile, SandboxPolicy, SessionSandbox } from "@nathapp/nax-agent";
import { backendUnavailable } from "#src/client/errors";
import type { ResolvedAcpOptions } from "#src/client/options";
import { digest, ensureOwnedStateDir } from "#src/client/policy-files";

export const _shellSandboxDeps = {
  homedir,
  realpath: (path: string): Promise<string> => realpath(path),
  platform,
  symlink,
  readlink,
};

/** Internal to the ACP package, not part of the ./client API. */
export type ShellSandboxPlan = {
  agent: "opencode" | "cursor" | "pi";
  policy: SandboxPolicy;
  policyContent: string;
  policyFile: string;
  prefix: string;
  home: string;
  runtime: string;
  workdir: string;
  verify: boolean;
  onUnwrapped: "rules" | "deny";
  piExtensions: "user" | "none";
  stripEnv: readonly string[];
};

/** One POSIX shell word; an embedded apostrophe closes, escapes, then reopens the quote. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Always wrap, including commands that already resemble a wrapper. */
export function wrapForSandbox(prefix: string, command: string): string {
  return prefix + shellQuote(command);
}

/** The suffix must be exactly one POSIX single-quoted word, not shell syntax. */
export function isSandboxWrapped(prefix: string, command: string): boolean {
  return command.startsWith(prefix) && /^'(?:[^']|'\\'')*'$/.test(command.slice(prefix.length));
}

/** Reuse the actual quoting implementation in each generated agent hook. */
export function sandboxWrapSnippet(prefix: string): string {
  return `const NAX_SANDBOX_PREFIX = ${JSON.stringify(prefix)};
function naxSandboxWrap(command) {
  return NAX_SANDBOX_PREFIX + (${shellQuote.toString()})(command);
}
`;
}

async function credentialPath(path: string): Promise<string | undefined> {
  try {
    return await _shellSandboxDeps.realpath(path);
  } catch (err) {
    // Only a missing file is safe to omit. Permission and other I/O failures refuse planning.
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw backendUnavailable(`the credential floor "${path}" could not be resolved`, { path, cause: err });
  }
}

async function withFloors(policy: SandboxPolicy, stateDir: string, home: string): Promise<SandboxPolicy> {
  // US-007 (M22): the owner check runs before anything else in the state directory
  // and outside the try/catch below, so its own refusal reaches the caller unchanged.
  await ensureOwnedStateDir(stateDir);
  let state: string;
  try {
    state = await _shellSandboxDeps.realpath(stateDir);
  } catch (err) {
    throw backendUnavailable(`the shell sandbox state directory "${stateDir}" could not be resolved`, {
      path: stateDir,
      cause: err,
    });
  }
  const credentials = await Promise.all([
    credentialPath(join(home, ".local", "share", "opencode", "auth.json")),
    credentialPath(join(home, ".pi", "agent", "auth.json")),
  ]);
  return {
    ...policy,
    denyWrite: [...policy.denyWrite, state],
    denyRead: [...policy.denyRead, ...credentials.filter((path) => path !== undefined)],
  };
}

function credentialEnvNames(options: ResolvedAcpOptions): readonly string[] {
  const secrets = new Set(options.secrets);
  return [
    ...new Set([
      ...(options.entry?.authEnv ?? []),
      ...Object.keys(options.env).filter((name) => secrets.has(options.env[name] ?? "")),
    ]),
  ].sort();
}

/** Plans only opted-in review commands with an available policy; does not write the policy file. */
export async function shellSandboxPlan(
  profile: AgentSessionProfile,
  options: ResolvedAcpOptions,
  sandbox: SessionSandbox | undefined,
  workdir: string,
): Promise<ShellSandboxPlan | undefined> {
  const settings = options.shellSandbox;
  const agent = options.agentName;
  if (profile !== "review" || settings === undefined || sandbox?.kind !== "policy") return undefined;
  if (agent !== "opencode" && agent !== "cursor" && agent !== "pi") return undefined;
  if (agent === "opencode" && settings.opencodeProjectConfig === "keep") return undefined;
  const home = _shellSandboxDeps.homedir();
  const policy = await withFloors(sandbox.policy, options.stateDir, home);
  const stripEnv = credentialEnvNames(options);
  const policyContent = JSON.stringify({ version: 1, home, stripEnv, policy });
  const policyFile = join(options.stateDir, "sandbox", `policy-${digest(policyContent)}.json`);
  const prefix = `${[settings.runtime, ...settings.runner, policyFile].map(shellQuote).join(" ")} `;
  return {
    agent,
    policy,
    policyContent,
    policyFile,
    prefix,
    home,
    runtime: settings.runtime,
    workdir,
    verify: agent === "cursor",
    onUnwrapped: settings.cursorOnUnwrapped,
    piExtensions: settings.piExtensions,
    stripEnv,
  };
}
