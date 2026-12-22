/**
 * The policy files Cursor and pi read (SPEC-cursor-pi-acp-read-only US-004).
 * Neither agent reads nax's rules directly: Cursor loads a `cli-config.json` from
 * `CURSOR_CONFIG_DIR` and pi loads an extension with `-e` and takes its tool
 * allowlist from `--tools`, so nax writes the files and points the process's
 * environment at them (rule-policy.ts).
 *
 * Each file is content-addressed — the first 16 hex characters of the SHA-256 of
 * its body — and written atomically through a temporary name in its target
 * directory, on every launch: Cursor rewrites its config itself, and a rewrite
 * replaces a planted or half-written file. The state directory's owner is the
 * trust boundary (M22): `ensureOwnedStateDir` creates it and then reads it back,
 * and every writer runs it before writing anything.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, sep } from "node:path";
import type { AgentSessionError } from "@nathapp/nax-agent";
import { backendUnavailable } from "#src/client/errors";

/** The parts of an lstat result the state-directory owner check reads. */
export interface StateDirStat {
  readonly uid: number;
  readonly mode: number;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

/** Every file-system call the writers make; a test overrides them before any real write. */
export interface PolicyFileDeps {
  mkdir(path: string, options: { readonly recursive: boolean; readonly mode: number }): Promise<unknown>;
  lstat(path: string): Promise<StateDirStat>;
  writeFile(path: string, content: string): Promise<unknown>;
  chmod(path: string, mode: number): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
}

export const _policyFilesDeps: PolicyFileDeps = { mkdir, lstat, writeFile, chmod, rename };

/** pi's rule or sandbox gate extension, and the wrapper `PI_ACP_PI_COMMAND` names. */
export type PiPolicyFile = "shell-gate" | "wrapper" | "sandbox-gate";

const PI_EXTENSIONS: Readonly<Record<PiPolicyFile, string>> = Object.freeze({
  "shell-gate": ".ts",
  wrapper: ".sh",
  "sandbox-gate": ".ts",
});

/** Nothing here is readable by another user: the directory is ours, the policy files are ours. */
const DIR_MODE = 0o700;
const CURSOR_CONFIG_MODE = 0o600;

/** The content-addressed part of a policy path. */
export function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Group and other write: the two bits that let another user plant a file in the directory. */
const OTHER_WRITE_BITS = 0o022;

function currentUid(): number | undefined {
  const uid = process.getuid;
  return uid === undefined ? undefined : uid();
}

function isEexist(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "EEXIST";
}

function isSeparator(char: string | undefined): boolean {
  return char === "/" || (sep === "\\" && char === "\\");
}

/**
 * `stateDir` with trailing path separators removed, keeping a filesystem root (`/`, `C:\`) as it
 * is. The owner check and every write use this one spelling: on POSIX `lstat("/state/")` follows a
 * symlink named `state`, so a trailing separator would hide the very link the check refuses.
 */
function normalizeStateDir(stateDir: string): string {
  const root = parse(stateDir).root;
  let end = stateDir.length;
  while (end > root.length && isSeparator(stateDir[end - 1])) end--;
  return stateDir.slice(0, end);
}

/** Every state-directory refusal: the backend-unavailable code, the path, and the way out. */
function stateDirRefused(stateDir: string, reason: string): AgentSessionError {
  return backendUnavailable(`${reason}: the directory can be removed or another stateDir passed`, {
    path: stateDir,
  });
}

/** Why `stats` is not a private directory of this user, or undefined when it is one. */
function ownerProblem(stateDir: string, stats: StateDirStat): string | undefined {
  if (stats.isSymbolicLink()) return `the state directory "${stateDir}" is a symbolic link, not a directory of its own`;
  if (!stats.isDirectory()) return `the state directory "${stateDir}" is not a directory`;
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    return `the state directory "${stateDir}" is owned by uid ${stats.uid}, not by this user (uid ${uid})`;
  }
  if ((stats.mode & OTHER_WRITE_BITS) !== 0) {
    const mode = (stats.mode & 0o777).toString(8);
    return `the state directory "${stateDir}" is writable by group or other users (mode 0${mode})`;
  }
  return undefined;
}

/**
 * Create `stateDir` (its parent recursively, itself non-recursively at 0700) and
 * then read it back: it must be a directory this user owns, not a symbolic link,
 * and writable by nobody else. The lstat runs after the mkdir, so a directory
 * another user created in between — our mkdir answers EEXIST — is refused (M22).
 * Nothing is written on a refusal; the message names the directory and says it
 * can be removed or another stateDir passed.
 */
export async function ensureOwnedStateDir(stateDir: string): Promise<void> {
  const dir = normalizeStateDir(stateDir);
  try {
    await _policyFilesDeps.mkdir(dirname(dir), { recursive: true, mode: DIR_MODE });
    await _policyFilesDeps.mkdir(dir, { recursive: false, mode: DIR_MODE });
  } catch (err) {
    if (!isEexist(err)) {
      throw stateDirRefused(dir, `the state directory "${dir}" could not be created: ${messageOf(err)}`);
    }
  }
  let stats: StateDirStat;
  try {
    stats = await _policyFilesDeps.lstat(dir);
  } catch (err) {
    throw stateDirRefused(dir, `the state directory "${dir}" could not be inspected: ${messageOf(err)}`);
  }
  const problem = ownerProblem(dir, stats);
  if (problem !== undefined) throw stateDirRefused(dir, problem);
}

/**
 * `target` with `content`, atomically and every time. The chmod runs on the
 * temporary file before the rename, so the umask cannot narrow the mode and no
 * reader ever sees a partial file. The temporary name is unique per call: two
 * opens racing on the same content (two sessions, one process) never rename each
 * other's file away. Any failure refuses the open — the caller has launched
 * nothing yet — naming the path that could not be written.
 */
async function writeAtomic(target: string, content: string, mode: number): Promise<void> {
  const dir = dirname(target);
  const temp = join(dir, `${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await _policyFilesDeps.mkdir(dir, { recursive: true, mode: DIR_MODE });
    await _policyFilesDeps.writeFile(temp, content);
    await _policyFilesDeps.chmod(temp, mode);
    await _policyFilesDeps.rename(temp, target);
  } catch (err) {
    throw backendUnavailable(`the read-only policy file "${target}" could not be written: ${messageOf(err)}`, {
      path: target,
    });
  }
}

/**
 * Write a nax-owned file under the state directory through the shared atomic
 * writer. The directory's owner check runs first, so a refused directory gets
 * no write at all; a later failure still names the policy file path.
 */
export async function writeStateFile(
  stateDir: string,
  relPath: string,
  content: string,
  mode: number,
): Promise<string> {
  const dir = normalizeStateDir(stateDir);
  await ensureOwnedStateDir(dir);
  const target = join(dir, relPath);
  await writeAtomic(target, content, mode);
  return target;
}

/** Cursor's isolated config: `<stateDir>/cursor/<h>/cli-config.json`. Returns the directory to point CURSOR_CONFIG_DIR at. */
export async function writeCursorPolicy(stateDir: string, content: string): Promise<string> {
  const dir = normalizeStateDir(stateDir);
  await ensureOwnedStateDir(dir);
  const cursorDir = join(dir, "cursor", digest(content));
  await writeAtomic(join(cursorDir, "cli-config.json"), content, CURSOR_CONFIG_MODE);
  return cursorDir;
}

/** pi's `<stateDir>/pi/<name>-<h><ext>`; returns the file path. */
export async function writePiFile(
  stateDir: string,
  name: PiPolicyFile,
  content: string,
  mode: number,
): Promise<string> {
  return writeStateFile(stateDir, join("pi", `${name}-${digest(content)}${PI_EXTENSIONS[name]}`), content, mode);
}
