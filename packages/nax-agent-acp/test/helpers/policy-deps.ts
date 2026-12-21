/**
 * A recording stand-in for `_policyFilesDeps` (SPEC-cursor-pi-acp-read-only
 * US-004): every call is recorded in the order it happened, and one named
 * operation can be made to reject. `lstat` answers a private directory of this
 * user (0700, not a symlink), so the state-directory owner check passes and its
 * calls show up in `io` like any other. Restore with the returned `restore()`,
 * or the next test would keep writing through the stub.
 */
import { _policyFilesDeps, type PolicyFileDeps, type StateDirStat } from "#src/client/policy-files";

const REAL_DEPS: PolicyFileDeps = { ..._policyFilesDeps };

export type PolicyOp = "mkdir" | "lstat" | "writeFile" | "chmod" | "rename";

export interface PolicyDepRecorder {
  /** Every call, as ["mkdir", path, options] and so on, in the order it happened. */
  readonly io: readonly (readonly unknown[])[];
  restore(): void;
}

/** A directory this user owns, mode 0700, not a symbolic link. */
function ownedDir(): StateDirStat {
  const uid = process.getuid;
  return {
    isSymbolicLink: () => false,
    isDirectory: () => true,
    uid: uid === undefined ? 0 : uid(),
    mode: 0o40700,
  };
}

export function stubPolicyDeps(fail?: PolicyOp): PolicyDepRecorder {
  const io: (readonly unknown[])[] = [];
  const act = (op: string, args: readonly unknown[]): void => {
    io.push([op, ...args]);
    if (fail === op) throw new Error("no space left on device");
  };
  _policyFilesDeps.mkdir = async (path, options) => {
    act("mkdir", [path, options]);
  };
  _policyFilesDeps.lstat = async (path) => {
    act("lstat", [path]);
    return ownedDir();
  };
  _policyFilesDeps.writeFile = async (path, content) => {
    act("writeFile", [path, content]);
  };
  _policyFilesDeps.chmod = async (path, mode) => {
    act("chmod", [path, mode]);
  };
  _policyFilesDeps.rename = async (from, to) => {
    act("rename", [from, to]);
  };
  return { io, restore: () => Object.assign(_policyFilesDeps, REAL_DEPS) };
}
