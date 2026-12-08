/**
 * Resolve the `@path` and `@server:uri` tokens in a typed chat message to content (or refusal)
 * records.
 *
 * The token pass — the grammar's walk, the resource branch, the dedup of repeated resource reads,
 * the message total cap the two branches share, and the envelope — belongs to every host that
 * mentions an MCP resource, so it lives in `@nathapp/nax-agent/mcp` as `expandMcpMentions`. What
 * stays here is the half that is nax's own: locating a file on disk, the repo boundary, the
 * git-ignore check, folder listings, file reads, images from files, and the `_mentionExpandDeps`
 * seams a test drives them through.
 *
 * That branch is the expander's `other` hook, and it charges the SAME budget the resource branch
 * charges: `budget.capTotal` for a body, `budget.addImage` for an image. A host that gave its hook
 * a private total would let a message carry four large files AND a large resource.
 *
 * A token no branch resolves stays plain text, and a branch that fails becomes a `refused` record
 * while the remaining tokens are still processed: the expander itself never rejects.
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { errorMessage, GIT_TIMEOUT_MS, gitWithTimeout } from "@nathapp/nax-agent/internal";
import { expandMcpMentions, type MentionExpandBudget } from "@nathapp/nax-agent/mcp";
import type { ChatMcpResources } from "../chat-mcp";
import { imageDescription, imageFromBytes, sniffImage } from "../images";
import { lineCount } from "./mention-resources";
import {
  type ExpandedMentions,
  MENTION_BINARY_PROBE_BYTES,
  MENTION_FILE_MAX_CHARS,
  MENTION_READ_MAX_BYTES,
  MENTION_REFUSAL_PREFIX,
  MENTION_TRAILING_PUNCTUATION,
  type MentionRecord,
  type MentionToken,
} from "./types";

/**
 * Where a mention is being resolved: the user's cwd, the repo it must stay inside, whether images
 * travel, and — when the chat attached one — the servers a `@server:uri` token may name.
 */
export interface MentionWhere {
  readonly cwd: string;
  readonly repoRoot: string;
  /** Whether the brain reads images; absent means it does not, and a mention keeps its path alone. */
  readonly images?: boolean;
  /** The attached servers' resources; absent means no token is a resource mention. */
  readonly resources?: ChatMcpResources;
}

export const _mentionExpandDeps = {
  realpath(path: string): Promise<string> {
    return realpath(path);
  },
  async stat(path: string): Promise<{ isDirectory: boolean; size: number; special?: true }> {
    const info = await stat(path);
    const isDirectory = info.isDirectory();
    return {
      isDirectory,
      size: info.size,
      ...(!info.isFile() && !isDirectory ? { special: true as const } : {}),
    };
  },
  async readBytes(path: string): Promise<Uint8Array> {
    // Bun.file has no byte-range slice of an unknown length; the whole file is the read.
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  },
  async readdir(path: string): Promise<readonly { name: string; isDirectory: boolean }[]> {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
  },
  async git(args: string[], cwd: string): Promise<{ stdout: string; exitCode: number; timedOut: boolean }> {
    const result = await gitWithTimeout(args, cwd, GIT_TIMEOUT_MS);
    // gitWithTimeout omits `timedOut` on every non-timeout return; normalize its meaning.
    return { stdout: result.stdout, exitCode: result.exitCode, timedOut: result.timedOut === true };
  },
};

/** A token that resolved to something on disk: the path a record carries, and its real path. */
interface Located {
  readonly path: string;
  readonly realPath: string;
}

/** What this host's branch needs for the whole message: where to look and what is already recorded. */
interface FileContext {
  readonly cwd: string;
  readonly realRoot: string | undefined;
  /** Whether the brain reads images: a mentioned image is the path alone when it does not. */
  readonly readsImages: boolean;
  /** The real paths already recorded, so a symlink to a mentioned file is mentioned once. */
  readonly seen: Set<string>;
}

/** One direct entry of a listed folder, before the trailing "/" a subfolder is shown with. */
interface FolderEntry {
  readonly name: string;
  readonly folder: boolean;
}

const OUTSIDE_REPO = "outside the repo";
const INSIDE_GIT_DIR = "inside .git";
const GIT_TIMED_OUT = "git timed out";
const IGNORED_BY_GIT = "ignored by git";
const GIT_DIR_SEGMENT = ".git";
/**
 * The ignore check. `check-ignore` refuses pathspec magic outright ("pathspec magic not
 * supported by this command") and `--literal-pathspecs` / `GIT_LITERAL_PATHSPECS` inject
 * exactly that, so either spelling exits 128 on every path (confirmed on git 2.50.1). Its
 * pathnames are matched literally as typed, which is the behaviour this step needs.
 */
const CHECK_IGNORE_ARGS: readonly string[] = ["check-ignore", "-q", "--"];
/**
 * The folder listing. `--literal-pathspecs` keeps a folder name containing glob characters out
 * of pathspec-magic interpretation, and `-z` makes each returned path NUL-terminated so a name
 * with a newline cannot split an entry.
 */
const LS_FILES_ARGS: readonly string[] = [
  "--literal-pathspecs",
  "ls-files",
  "-z",
  "--cached",
  "--others",
  "--exclude-standard",
  "--",
];
/** The pathspec that names the cwd itself, whose entries are each listed path's first segment. */
const ROOT_PATHSPEC = ".";
const PATH_ONLY_FILE_TOO_LARGE = "path only: file too large";
const PATH_ONLY_NOT_REGULAR_FILE = "path only: not a regular file";
const PATH_ONLY_BINARY = "path only: binary";
/** A mentioned image on a brain that cannot read one: the path travels, as it did before images. */
const PATH_ONLY_NO_IMAGES = "path only: model cannot read images";
/** The prefix of every refusal `imageFromBytes` gives, worded as a path-only record's note. */
const PATH_ONLY_PREFIX = "path only: ";
/** What an image record's note opens with, before the description of the image itself. */
const IMAGE_NOTE_LEAD = "image · ";
/** A folder listing is one entry per line, and every line of a file body ends with this. */
const NEWLINE = "\n";
/** Paths git lists are always "/"-separated, whatever the platform's `sep` is. */
const PATH_SEPARATOR = "/";
const FOLDER_SUFFIX = "/";
const NUL = "\0";

/**
 * Expand every resolvable token in `text` into at most one record, in the order typed.
 *
 * The pass itself is the shared one; this call supplies nax's file branch as its `other` hook and
 * points `workdir` at the user's cwd, which is both where a file is looked for and what a resource
 * read is made against.
 *
 * Never rejects: a token that cannot be resolved stays plain text, and a token whose handling
 * fails becomes a `refused` record while the remaining tokens are still processed.
 */
export async function expandChatMentions(text: string, where: MentionWhere): Promise<ExpandedMentions> {
  const ctx: FileContext = {
    cwd: where.cwd,
    realRoot: await realPathOrUndefined(where.repoRoot),
    readsImages: where.images === true,
    seen: new Set(),
  };
  return expandMcpMentions(text, {
    workdir: where.cwd,
    ...(where.resources === undefined ? {} : { resources: where.resources }),
    other: (token, budget) => expandFileMention(token, ctx, budget),
  });
}

/**
 * nax's branch: one record per distinct file, charged against the message budget the resource
 * branch charges too.
 *
 * The catch is this branch's own, and it records `located.path` — the path the retry actually
 * found — rather than the token's, so a refusal names the file the person's mention resolved to.
 */
async function expandFileMention(
  token: MentionToken,
  ctx: FileContext,
  budget: MentionExpandBudget,
): Promise<MentionRecord | undefined> {
  const located = await locate(token, ctx.cwd);
  if (located === undefined || ctx.seen.has(located.realPath)) return undefined;
  ctx.seen.add(located.realPath);
  try {
    const refusal = boundaryRefusal(located.realPath, ctx.realRoot);
    if (refusal !== undefined) return refused(located.path, refusal);
    const ignored = await targetIgnoredRefusal(located, ctx);
    if (ignored !== undefined) return refused(located.path, ignored);
    return await contentRecord(located, ctx, budget);
  } catch (err) {
    return refused(located.path, errorMessage(err));
  }
}

/** Step 1: resolve the typed path, retrying once without trailing punctuation when unquoted. */
async function locate(token: MentionToken, cwd: string): Promise<Located | undefined> {
  const direct = await realPathOrUndefined(resolve(cwd, token.path));
  if (direct !== undefined) return { path: token.path, realPath: direct };
  if (token.quoted) return undefined;
  const stripped = token.path.replace(MENTION_TRAILING_PUNCTUATION, "");
  if (stripped === "" || stripped === token.path) return undefined;
  const retried = await realPathOrUndefined(resolve(cwd, stripped));
  return retried === undefined ? undefined : { path: stripped, realPath: retried };
}

/** Step 3: the real path must be the repo root or below it, and must not descend into `.git`. */
function boundaryRefusal(realPath: string, realRoot: string | undefined): string | undefined {
  if (realRoot === undefined) return OUTSIDE_REPO;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realPath === realRoot) return undefined;
  if (!realPath.startsWith(prefix)) return OUTSIDE_REPO;
  const segments = realPath.slice(prefix.length).split(sep);
  return segments.some((segment) => segment.toLowerCase() === GIT_DIR_SEGMENT) ? INSIDE_GIT_DIR : undefined;
}

/**
 * Step 4: ask git about one path, in `cwd`. An ignored path or a failure to get a verdict
 * refuses; only exit code 1 ("not ignored") lets the mention through.
 */
async function ignoredRefusal(path: string, cwd: string): Promise<string | undefined> {
  const result = await _mentionExpandDeps.git([...CHECK_IGNORE_ARGS, path], cwd);
  if (result.timedOut) return GIT_TIMED_OUT;
  if (result.exitCode === 0) return IGNORED_BY_GIT;
  return result.exitCode === 1 ? undefined : `git check-ignore failed (exit ${result.exitCode})`;
}

/**
 * Step 4 for both of a mention's names, since they can differ: the path as typed — which git
 * matches literally, and which a symlink can carry under any name — and, when the real path
 * sits below the real repo root, that canonical path relative to it. Without the second ask, a
 * committed `notes.txt -> ../.env` attaches the ignored `.env` git refuses directly.
 */
async function targetIgnoredRefusal(located: Located, ctx: FileContext): Promise<string | undefined> {
  const typed = await ignoredRefusal(located.path, ctx.cwd);
  if (typed !== undefined || ctx.realRoot === undefined) return typed;
  const realRelative = relative(ctx.realRoot, located.realPath).split(sep).join(PATH_SEPARATOR);
  return realRelative === "" ? undefined : ignoredRefusal(realRelative, ctx.realRoot);
}

/** Steps 5-9: a folder listing, or a file body bounded by size, image, binary, cut and the total cap. */
async function contentRecord(located: Located, ctx: FileContext, budget: MentionExpandBudget): Promise<MentionRecord> {
  const info = await _mentionExpandDeps.stat(located.realPath);
  if (info.special) return pathOnly(located.path, PATH_ONLY_NOT_REGULAR_FILE);
  if (info.isDirectory) return folderRecord(located, ctx, budget);
  if (info.size > MENTION_READ_MAX_BYTES) return pathOnly(located.path, PATH_ONLY_FILE_TOO_LARGE);
  const bytes = await _mentionExpandDeps.readBytes(located.realPath);
  const image = imageRecord(located, bytes, ctx, budget);
  if (image !== undefined) return image;
  if (isBinary(bytes)) return pathOnly(located.path, PATH_ONLY_BINARY);
  return budget.capTotal(textRecord(located, new TextDecoder().decode(bytes)));
}

/**
 * The image step, between the read ceiling and the binary probe: bytes that are an image travel
 * as an attachment when the brain reads images, and as their path alone when it does not. A
 * header that is not an image is not this step's business, so the file carries on as text.
 */
function imageRecord(
  located: Located,
  bytes: Uint8Array,
  ctx: FileContext,
  budget: MentionExpandBudget,
): MentionRecord | undefined {
  if (sniffImage(bytes) === undefined) return undefined;
  if (!ctx.readsImages) return pathOnly(located.path, PATH_ONLY_NO_IMAGES);
  const result = imageFromBytes(bytes, located.path);
  if ("refusal" in result) return pathOnly(located.path, `${PATH_ONLY_PREFIX}${result.refusal}`);
  // The shared budget, so an image and a resource's body are counted by the one pass.
  budget.addImage(result.image);
  return { path: located.path, status: "image", note: `${IMAGE_NOTE_LEAD}${imageDescription(result.image)}`, body: "" };
}

/** Step 5: the folder's direct entries, one per line, subfolders suffixed with "/". */
async function folderRecord(located: Located, ctx: FileContext, budget: MentionExpandBudget): Promise<MentionRecord> {
  const entries = await folderEntries(located, ctx.cwd);
  const record: MentionRecord = {
    path: located.path,
    status: "folder",
    note: `${entries.length} entries`,
    body: entries.map(formatEntry).join(NEWLINE),
  };
  return budget.capTotal(record);
}

/** §Folder listing: git's view when it has one, the directory itself when git says no. */
async function folderEntries(located: Located, cwd: string): Promise<FolderEntry[]> {
  const pathspec = folderPathspec(cwd, located.path);
  const listed = await _mentionExpandDeps.git([...LS_FILES_ARGS, pathspec], cwd);
  const entries =
    listed.exitCode === 0 ? parseListedPaths(listed.stdout, pathspec) : await readdirEntries(located.realPath);
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The folder's cwd-relative path with exactly one trailing "/", or "." for the cwd itself.
 *
 * Derived from the typed path resolved against `cwd`, never from the real path: `realpath`
 * canonicalises (a symlinked cwd, macOS's `/var` -> `/private/var`), and a pathspec computed
 * across those two frames escapes the repo and makes every listing fall back to `readdir`.
 */
function folderPathspec(cwd: string, path: string): string {
  const rel = relative(cwd, resolve(cwd, path)).split(sep).join(PATH_SEPARATOR).replace(/\/+$/, "");
  return rel === "" || rel === ROOT_PATHSPEC ? ROOT_PATHSPEC : `${rel}${FOLDER_SUFFIX}`;
}

/** One entry per first path segment below the pathspec; a segment followed by more path is a folder. */
function parseListedPaths(stdout: string, pathspec: string): FolderEntry[] {
  const prefix = pathspec === ROOT_PATHSPEC ? "" : pathspec;
  const entries = new Map<string, boolean>();
  for (const path of stdout.split(NUL)) {
    if (!path.startsWith(prefix)) continue;
    const segments = path
      .slice(prefix.length)
      .split(PATH_SEPARATOR)
      .filter((segment) => segment !== "");
    const name = segments[0];
    if (name === undefined) continue;
    entries.set(name, (entries.get(name) ?? false) || segments.length > 1);
  }
  return [...entries].map(([name, folder]) => ({ name, folder }));
}

async function readdirEntries(realPath: string): Promise<FolderEntry[]> {
  const entries = await _mentionExpandDeps.readdir(realPath);
  return entries.map((entry) => ({ name: entry.name, folder: entry.isDirectory }));
}

function formatEntry(entry: FolderEntry): string {
  return entry.folder ? `${entry.name}${FOLDER_SUFFIX}` : entry.name;
}

/** Step 7: a NUL in the probed head marks the file binary. */
function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, MENTION_BINARY_PROBE_BYTES).includes(0);
}

/** Step 8: the whole text when it fits, else the longest whole-line prefix within the cap. */
function textRecord(located: Located, text: string): MentionRecord {
  const lines = lineCount(text);
  if (text.length <= MENTION_FILE_MAX_CHARS) {
    return { path: located.path, status: "attached", note: `${lines} lines`, body: text };
  }
  const cut = cutBody(text);
  return { path: located.path, status: "cut", note: `first ${cut.lines} of ${lines} lines`, body: cut.body };
}

/**
 * The longest prefix of whole lines (each keeping its newline) within the per-file cap. When
 * even the first line overflows it, the prefix is the first cap characters, counted as one line.
 */
function cutBody(text: string): { readonly body: string; readonly lines: number } {
  let end = 0;
  let lines = 0;
  for (
    let newline = text.indexOf(NEWLINE);
    newline !== -1 && newline + 1 <= MENTION_FILE_MAX_CHARS;
    newline = text.indexOf(NEWLINE, newline + 1)
  ) {
    end = newline + 1;
    lines += 1;
  }
  return lines === 0 ? { body: text.slice(0, MENTION_FILE_MAX_CHARS), lines: 1 } : { body: text.slice(0, end), lines };
}

function pathOnly(path: string, note: string): MentionRecord {
  return { path, status: "path-only", note, body: "" };
}

function refused(path: string, reason: string): MentionRecord {
  return { path, status: "refused", note: `${MENTION_REFUSAL_PREFIX}${reason}`, body: "" };
}

async function realPathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await _mentionExpandDeps.realpath(path);
  } catch {
    // A path that does not exist is not an error here: the mention simply stays plain text.
    return undefined;
  }
}
