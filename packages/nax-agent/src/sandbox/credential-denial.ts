/**
 * Which built-in credential store a denied command named, if any. Only the
 * built-in list counts: a tool such as kubectl needs its own file there, so the
 * escape is the right next step. nax's own credentials stay out, and so does
 * every store that a `filesystem.denyRead` entry of the user overlaps: no hint
 * points a command around those.
 */
import { join, resolve } from "node:path";
import { isInside, realOrRaw } from "#src/internal/realpath";
import { BUILTIN_CREDENTIAL_READ_DENIES } from "./defaults.ts";
import { LIKELY_SANDBOX_DENIAL } from "./messages.ts";
import { expandHome } from "./policy-builder.ts";

const PATH_REFUSAL = /operation not permitted/i;

export interface CredentialDenial {
  /** The store as the sandbox lists it, for example `<home>/.kube`. */
  readonly path: string;
  /** False when another refused line names no store: that denial may be the real failure. */
  readonly only: boolean;
}

export interface CredentialDenialInput {
  readonly stderr: string;
  readonly home: string;
  readonly root: string;
  /** `filesystem.denyRead` as configured. */
  readonly userDenyRead: readonly string[];
}

interface Store {
  readonly path: string;
  /** The path as written and as resolved: a tool may print either. */
  readonly spellings: readonly string[];
}

/** Whole path components only: `.kube-old`, `.npmrc.bak` and `/backup/<home>/.kube` are other files. */
function namesPath(line: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w-]|\\.\\w)`).test(line);
}

const namesStore = (line: string, store: Store): boolean => store.spellings.some((path) => namesPath(line, path));

/** Compares resolved paths (`isInside` follows links on both sides). */
function overlaps(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a);
}

/** The path must be on the refused line itself; a mention elsewhere proves nothing. */
export function credentialDenial(input: CredentialDenialInput): CredentialDenial | undefined {
  const { home, root } = input;
  const refused = input.stderr.split("\n").filter((line) => LIKELY_SANDBOX_DENIAL.test(line));
  const userDenied = input.userDenyRead.map((p) => resolve(root, expandHome(p, home)));
  const stores = BUILTIN_CREDENTIAL_READ_DENIES.map((rel): Store => {
    const path = join(home, rel);
    return { path, spellings: [...new Set([path, realOrRaw(path)])] };
  }).filter((store) => !userDenied.some((denied) => overlaps(denied, store.path)));
  const named = stores.find((store) => refused.some((line) => PATH_REFUSAL.test(line) && namesStore(line, store)));
  if (named === undefined) return undefined;
  return { path: named.path, only: refused.every((line) => stores.some((store) => namesStore(line, store))) };
}
