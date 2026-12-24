/** File discovery and mode-preserving I/O for `nax config migrate`. */
import type { Stats } from "node:fs";
import { chmod, lstat, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { GLOBAL_LOCAL_CONFIG_FILE, globalConfigDir, PROJECT_LOCAL_CONFIG_FILE, projectConfigDir } from "@/config";

export interface ConfigLayer {
  readonly kind: "global" | "project" | "package" | "profile";
  readonly path: string;
  /** Applied at this layer for the local veto, never to authorize shared rewrites. */
  readonly local?: string;
  /** The same-named global profile that `loadProfile` merges this profile over. */
  readonly base?: string;
  /** Where the profiles this config file names are read from, for a config layer. */
  readonly profiles?: { readonly dir: string; readonly baseDir?: string };
}

export interface ConfigTarget {
  readonly path: string;
  /** Ordered from global through the layer containing this target. */
  readonly layers: readonly ConfigLayer[];
}

export interface ConfigDocument {
  readonly doc: Record<string, unknown>;
  readonly text: string;
  readonly mode: number;
}

async function writeConfigFileAtomic(path: string, content: string, mode: number): Promise<void> {
  const tmpPath = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    // Never create a more permissive file, even briefly. Restore bits masked by umask before rename.
    await Bun.write(tmpPath, content, { mode, createPath: false });
    await chmod(tmpPath, mode);
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export const _configMigrateFileDeps = {
  lstat: (path: string) => lstat(path),
  stat: (path: string) => stat(path),
  readdir: (path: string) => readdir(path, { withFileTypes: true }),
  readText: (path: string) => Bun.file(path).text(),
  writeFileAtomic: writeConfigFileAtomic,
};

interface Survey {
  readonly deps: typeof _configMigrateFileDeps;
  readonly failure: (path: string, reason: string) => void;
}

function isMissingPath(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

/**
 * Only the selected project root (canonicalized by validateDirectory) and the
 * user's global config root are trusted. Check every directory below them
 * without following links, including the package path outside `.nax/mono`.
 */
async function safeDirectory(root: string, dir: string, survey: Survey): Promise<boolean> {
  const rel = relative(root, dir);
  if (isAbsolute(rel) || rel.split(sep).includes("..")) {
    survey.failure(dir, "outside the config scope");
    return false;
  }
  let path = root;
  try {
    for (const segment of rel.split(sep)) {
      path = join(path, segment);
      const info = await survey.deps.lstat(path);
      if (!info.isDirectory()) {
        survey.failure(path, info.isSymbolicLink() ? "refusing to follow a directory symlink" : "not a directory");
        return false;
      }
    }
    return true;
  } catch (err) {
    if (!isMissingPath(err)) survey.failure(path, errorMessage(err));
    return false;
  }
}

/** Missing directories are normal. Report all other errors and continue with sibling scopes. */
async function entries(dir: string, survey: Survey) {
  try {
    return await survey.deps.readdir(dir);
  } catch (err) {
    if (!isMissingPath(err)) survey.failure(dir, errorMessage(err));
    return [];
  }
}

function byPath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Only descend into real directories. Include hidden names and let lstat inspect every config.json. */
async function packageDirs(mono: string, survey: Survey): Promise<string[]> {
  const packages: string[] = [];
  const pending = [mono];
  for (const dir of pending) {
    for (const entry of await entries(dir, survey)) {
      if (entry.name === "config.json" && dir !== mono) packages.push(relative(mono, dir));
      if (entry.isDirectory()) pending.push(join(dir, entry.name));
    }
  }
  return packages.sort(byPath);
}

async function profiles(
  scope: { root: string; dir: string; baseDir?: string },
  layers: readonly ConfigLayer[],
  survey: Survey,
): Promise<ConfigTarget[]> {
  const dir = join(scope.dir, "profiles");
  if (!(await safeDirectory(scope.root, dir, survey))) return [];
  return (await entries(dir, survey))
    .map((entry) => entry.name)
    .filter((file) => file.endsWith(".json"))
    .sort(byPath)
    .map((file) => {
      const path = join(dir, file);
      const base = scope.baseDir && join(scope.baseDir, "profiles", file);
      return { path, layers: [...layers, { kind: "profile", path, base }] };
    });
}

export async function surveyCandidates(naxDir: string | null, survey: Survey): Promise<ConfigTarget[]> {
  const global = globalConfigDir();
  const shared = join(global, "config.json");
  const local = join(global, GLOBAL_LOCAL_CONFIG_FILE);
  const globals: ConfigLayer[] = [{ kind: "global", path: shared, local, profiles: { dir: join(global, "profiles") } }];
  const targets: ConfigTarget[] = [
    { path: shared, layers: globals },
    { path: local, layers: globals },
    ...(await profiles({ root: global, dir: global }, globals, survey)),
  ];
  if (naxDir === null) return targets;
  const root = dirname(naxDir);
  if (!(await safeDirectory(root, naxDir, survey))) return targets;
  const project = join(naxDir, "config.json");
  const projectLocal = join(naxDir, PROJECT_LOCAL_CONFIG_FILE);
  const baseDir = join(global, "profiles");
  const base: ConfigLayer[] = [
    ...globals,
    { kind: "project", path: project, local: projectLocal, profiles: { dir: join(naxDir, "profiles"), baseDir } },
  ];
  targets.push(
    { path: project, layers: base },
    { path: projectLocal, layers: base },
    ...(await profiles({ root, dir: naxDir, baseDir: global }, base, survey)),
  );
  const mono = join(naxDir, "mono");
  if (!(await safeDirectory(root, mono, survey))) return targets;
  for (const pkg of await packageDirs(mono, survey)) {
    const path = join(mono, pkg, "config.json");
    const dir = projectConfigDir(join(root, pkg));
    const layers: ConfigLayer[] = [
      ...base,
      { kind: "package", path, profiles: { dir: join(dir, "profiles"), baseDir } },
    ];
    targets.push({ path, layers });
    targets.push(...(await profiles({ root, dir, baseDir: global }, layers, survey)));
  }
  return targets;
}

function isDocument(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A file symlink can supply declarations to dependent files but is never a write target. */
export async function readConfigFile(path: string, survey: Survey) {
  let entry: Stats;
  try {
    entry = await survey.deps.lstat(path);
  } catch (err) {
    if (!isMissingPath(err)) survey.failure(path, errorMessage(err));
    return;
  }
  const document = await readDocument(path, entry, survey);
  return { symlink: entry.isSymbolicLink(), document };
}

async function readDocument(path: string, entry: Stats, survey: Survey): Promise<ConfigDocument | undefined> {
  let text: string;
  let mode: number;
  try {
    const info = entry.isSymbolicLink() ? await survey.deps.stat(path) : entry;
    if (!info.isFile()) {
      survey.failure(path, "could not be read: not a regular file");
      return;
    }
    mode = info.mode & 0o777;
    text = await survey.deps.readText(path);
  } catch {
    survey.failure(path, "could not be read");
    return;
  }
  try {
    const doc: unknown = JSON.parse(text);
    if (isDocument(doc)) return { doc, text, mode };
    survey.failure(path, "not a JSON object");
  } catch {
    // Parser errors can quote secrets from the document.
    survey.failure(path, "not valid JSON");
  }
}
