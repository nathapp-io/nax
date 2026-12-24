/**
 * `nax config migrate` — rewrite the old `{ agent, model: "<tier>" }` selector
 * spelling on disk as the explicit `{ agent, tier, effort? }` shape (US-004).
 *
 * The command reads the same files the loader does — the global `config.json`,
 * `config.local.json` and `profiles/*.json`, the same three under the project's
 * `.nax/`, every `.nax/mono/<package>/config.json` and each such package's
 * `.nax/profiles/*.json` — and classifies the selectors through the converter's
 * module (`findModelSelectorSites`, `classifyModelSelector`), so a site the
 * load-time converter rewrites cannot be missed here.
 *
 * Tier names come from the file's own `models` merged over the lower layers' and
 * the built-in defaults, and a file's `config.local.json` contributes its
 * `models` to itself only: a shared file is never rewritten to a tier that one
 * machine declares. Everything the command refuses to rewrite is printed as a
 * `skip` with its reason; only selectors are ever printed, never other file
 * content, and a rewritten file keeps its key order, its final newline (or lack
 * of one) and its permission mode, written atomically through a temp file
 * created with that mode and renamed over the original.
 *
 * A dry run is the default. `--write` applies the rewrites. The exit code is 0
 * when every file was handled and 1 when any file could not be read, parsed or
 * written — a bad file is named on stderr and any file classified against it
 * is skipped rather than rewritten, while the others are still handled.
 */
import { chmod, lstat, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { Command } from "commander";
import {
  applyModelSelectorReplacements,
  classifyModelSelector,
  DEFAULT_CONFIG,
  deepMergeConfig,
  defaultAgentOf,
  findModelSelectorSites,
  findProjectDir,
  GLOBAL_LOCAL_CONFIG_FILE,
  globalConfigDir,
  type ModelSelectorReplacement,
  type ModelSelectorSite,
  type ModelsConfig,
  modelsOf,
  PROJECT_LOCAL_CONFIG_FILE,
  projectConfigDir,
  validateDirectory,
} from "@/config";

/** Printed on a dry run that found something to rewrite (AC-23). */
const UPGRADE_NOTE = "Upgrade every nax that shares these files first: older versions cannot read the tier spelling.";

/** The selector shape the schema refuses but the migration only reports (AC-17). */
const CONFLICT_REASON = 'it holds "model" together with "tier" or "effort"';

/** A `$` in the value is a reference the command does not resolve (AC-16). */
const REFERENCE_REASON = 'its "model" holds a "$" reference, so it is not resolved here';

/** The label column of a finding line, as wide as `rewrite`. */
const LABEL_WIDTH = 7;

/** A config file the command may handle, with the layers its tier names are read from. */
interface ConfigTarget {
  /** Absolute path of the file. */
  readonly path: string;
  /** Files merged below this one, furthest ancestor first. All precede it in the survey. */
  readonly layers: readonly string[];
  /** The same directory's `config.local.json`, whose `models` count only for itself. */
  readonly localFile: string | null;
}

/** What the command owns for one run: the parsed files, the tally and the streams. */
interface Migration {
  readonly write: boolean;
  /** Every file read so far, keyed by path. A file that failed to read is absent. */
  readonly docs: Map<string, Record<string, unknown>>;
  /** Config files that could not be read or parsed: files layered over them must not be rewritten. */
  readonly failedLayers: Set<string>;
  readonly projectRoot: string | null;
  readonly deps: ConfigMigrateDeps;
  rewrites: number;
  files: number;
  skips: number;
  failed: boolean;
}

/** One selector's decision. `none` means it names a model id and is not reported. */
type SiteDecision =
  | { readonly kind: "rewrite"; readonly value: unknown; readonly after: string }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "none" };

/** What one file's selectors came to. */
interface FileFindings {
  /** The lines printed under the file's header, in site order. */
  readonly lines: readonly string[];
  readonly replacements: readonly ModelSelectorReplacement[];
  readonly skips: number;
}

/** What a file gave the command: its document, its text and its permission mode. */
type ReadOutcome =
  | { readonly ok: true; readonly doc: Record<string, unknown>; readonly text: string; readonly mode: number }
  | { readonly ok: false; readonly reason: string };

export const _configMigrateDeps = {
  writeOut: (text: string): void => {
    process.stdout.write(text);
  },
  writeErr: (text: string): void => {
    process.stderr.write(text);
  },
  /** Write `content` at `path` atomically, keeping `mode` (AC-6). */
  writeFileAtomic: (path: string, content: string, mode: number): Promise<void> =>
    writeConfigFileAtomic(path, content, mode),
  setExitCode: (code: number): void => {
    process.exitCode = code;
  },
};

export type ConfigMigrateDeps = typeof _configMigrateDeps;

export interface ConfigMigrateOptions {
  /** The parent `config` command's `-d, --dir`, via `optsWithGlobals`. */
  readonly dir: string;
  /** Apply the rewrites; without it the command is a dry run. */
  readonly write?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Code-point order, so a survey reads the same on every platform. */
function byPath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The path as the report names it: project-root-relative inside a project,
 * `~`-rooted inside the home directory, and as it is anywhere else.
 */
export function displayPath(path: string, projectRoot: string | null): string {
  const inside = (from: string): string | undefined => {
    const rel = relative(from, path);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel.split(sep).join("/");
  };
  const projectRel = projectRoot === null ? undefined : inside(projectRoot);
  if (projectRel !== undefined) return projectRel;
  const homeRel = inside(homedir());
  return homeRel === undefined ? path : `~/${homeRel}`;
}

/** What `lstat` said about a config path. */
type EntryKind =
  | { readonly kind: "absent" }
  | { readonly kind: "symlink" }
  | { readonly kind: "file" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** True for the one filesystem error that means "there is nothing there" (ENOENT). */
function isMissingPath(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

/**
 * Inspect a config path without following a symlink. Only ENOENT is "there is
 * nothing there": any other failure (ENOTDIR, EACCES, EIO) is returned so the
 * caller names the path instead of silently treating an inaccessible config
 * file as an absent one.
 */
async function inspectEntry(path: string): Promise<EntryKind> {
  try {
    const info = await lstat(path);
    return info.isSymbolicLink() ? { kind: "symlink" } : { kind: "file" };
  } catch (err) {
    if (isMissingPath(err)) return { kind: "absent" };
    return { kind: "unreadable", reason: errorMessage(err) };
  }
}

/** A profile file's `json` sibling discovery: one profiles directory, only ENOENT is absence. */
async function profileTargets(profilesDir: string, layers: readonly string[], run: Migration): Promise<ConfigTarget[]> {
  let files: string[];
  try {
    files = await readdir(profilesDir);
  } catch (err) {
    // Only a missing profiles directory is the common no-profiles case. Any
    // other failure (ENOTDIR, EACCES, EIO) leaves files unread, so it is
    // reported against the directory and the other scopes still run.
    if (isMissingPath(err)) return [];
    reportFailure(run, displayPath(profilesDir, run.projectRoot), errorMessage(err));
    return [];
  }
  return files
    .filter((file) => file.endsWith(".json"))
    .map((file) => ({ path: join(profilesDir, file), layers, localFile: null }))
    .sort((left, right) => byPath(left.path, right.path));
}

/** The package dirs of `.nax/mono`, or the reason the scan could not run. */
type MonoScan =
  | { readonly kind: "ok"; readonly packageDirs: readonly string[] }
  | { readonly kind: "unreadable"; readonly reason: string };

/** The package dirs that hold a `.nax/mono/<package>/config.json`, relative and POSIX-separated. */
async function monoPackageDirs(naxDir: string): Promise<MonoScan> {
  const dirs: string[] = [];
  try {
    for await (const path of new Bun.Glob("**/config.json").scan({ cwd: join(naxDir, "mono"), onlyFiles: true })) {
      const segments = path.split(/[\\/]/);
      if (segments.length >= 2) dirs.push(segments.slice(0, -1).join("/"));
    }
  } catch (err) {
    // A missing mono directory is the common case: the project has no package
    // configs. Any other failure leaves config files unread, so it is reported.
    if (isMissingPath(err)) return { kind: "ok", packageDirs: [] };
    return { kind: "unreadable", reason: errorMessage(err) };
  }
  return { kind: "ok", packageDirs: dirs.sort(byPath) };
}

/** Each package's own config, then the profiles beside it. */
async function packageTargets(
  projectRoot: string,
  naxDir: string,
  base: readonly string[],
  run: Migration,
): Promise<ConfigTarget[]> {
  const scan = await monoPackageDirs(naxDir);
  if (scan.kind === "unreadable") {
    reportFailure(run, displayPath(join(naxDir, "mono"), run.projectRoot), scan.reason);
    return [];
  }
  const targets: ConfigTarget[] = [];
  for (const packageDir of scan.packageDirs) {
    const monoConfig = join(naxDir, "mono", packageDir, "config.json");
    targets.push({ path: monoConfig, layers: base, localFile: null });
    const packageRoot = join(projectRoot, packageDir);
    targets.push(
      ...(await profileTargets(join(projectConfigDir(packageRoot), "profiles"), [...base, monoConfig], run)),
    );
  }
  return targets;
}

/** Every candidate file of the global scope, then — with a project — of the project scope. */
async function surveyCandidates(naxDir: string | null, run: Migration): Promise<ConfigTarget[]> {
  const projectRoot = run.projectRoot;
  const globalConfigPath = join(globalConfigDir(), "config.json");
  const globalLocalPath = join(globalConfigDir(), GLOBAL_LOCAL_CONFIG_FILE);
  const candidates: ConfigTarget[] = [
    { path: globalConfigPath, layers: [], localFile: globalLocalPath },
    { path: globalLocalPath, layers: [globalConfigPath], localFile: null },
    ...(await profileTargets(join(globalConfigDir(), "profiles"), [globalConfigPath], run)),
  ];
  if (projectRoot === null || naxDir === null) return candidates;
  const projectConfigPath = join(naxDir, "config.json");
  const projectLocalPath = join(naxDir, PROJECT_LOCAL_CONFIG_FILE);
  const base = [globalConfigPath, projectConfigPath];
  candidates.push(
    { path: projectConfigPath, layers: [globalConfigPath], localFile: projectLocalPath },
    { path: projectLocalPath, layers: base, localFile: null },
    ...(await profileTargets(join(projectConfigDir(projectRoot), "profiles"), base, run)),
    ...(await packageTargets(projectRoot, naxDir, base, run)),
  );
  return candidates;
}

/** The candidates that exist, deduplicated, in the order their layers are read. */
async function existingTargets(candidates: readonly ConfigTarget[], run: Migration): Promise<ConfigTarget[]> {
  const seen = new Set<string>();
  const targets: ConfigTarget[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    const entry = await inspectEntry(candidate.path);
    if (entry.kind === "absent") continue;
    if (entry.kind === "unreadable") {
      run.failedLayers.add(candidate.path);
      reportFailure(run, displayPath(candidate.path, run.projectRoot), entry.reason);
      continue;
    }
    seen.add(candidate.path);
    targets.push(candidate);
  }
  return targets;
}

async function readConfigFile(path: string): Promise<ReadOutcome> {
  let text: string;
  let mode: number;
  try {
    text = await Bun.file(path).text();
    mode = (await stat(path)).mode & 0o777;
  } catch {
    return { ok: false, reason: "could not be read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message quotes the offending source text, which may be a
    // secret, so the reason is stated without it.
    return { ok: false, reason: "not valid JSON" };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: "not a JSON object" };
  return { ok: true, doc: parsed, text, mode };
}

/** The config a file's selector is read against: its own `models` over its layers' and the defaults. */
function mergeLayers(
  target: ConfigTarget,
  docs: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> {
  let merged: Record<string, unknown> = { models: DEFAULT_CONFIG.models };
  for (const path of [...target.layers, target.path]) {
    const doc = docs.get(path);
    if (doc !== undefined) merged = deepMergeConfig(merged, doc);
  }
  return merged;
}

/** The same merge plus the sibling `config.local.json`, for telling its tiers apart (AC-13). */
function localModelsOf(
  target: ConfigTarget,
  merged: Record<string, unknown>,
  docs: ReadonlyMap<string, Record<string, unknown>>,
): ModelsConfig | undefined {
  const localDoc = target.localFile === null ? undefined : docs.get(target.localFile);
  return localDoc === undefined ? undefined : modelsOf(deepMergeConfig(merged, localDoc));
}

/** A selector as the report spells it: `{ agent: native, model: fast }`. */
function spellSelector(entries: readonly (readonly [string, string])[]): string {
  return `{ ${entries.map(([key, value]) => `${key}: ${value}`).join(", ")} }`;
}

/** A site that names a ladder rung cannot carry an effort suffix, so it is reported (AC-15). */
function noEffortSkip(site: ModelSelectorSite, effort: string): SiteDecision {
  return {
    kind: "skip",
    reason: `${site.noEffortSite} carries no effort, so the [${effort}] suffix cannot be rewritten`,
  };
}

/** What a file's selector is classified against. */
interface FileModels {
  /** The file's own `models` over its layers' and the defaults. */
  readonly models: ModelsConfig;
  readonly defaultAgent: string;
  /** The same merge plus the sibling `config.local.json`, for telling its tiers apart (AC-13). */
  readonly localModels: ModelsConfig | undefined;
  /** Set when a layer could not be read, so no selector of this file may be rewritten. */
  readonly blockedReason: string | undefined;
}

/** A selector that names no tier of its own — only the sibling `config.local.json` may declare one. */
function localTierSkip(site: ModelSelectorSite, declared: FileModels): SiteDecision {
  if (declared.localModels === undefined) return { kind: "none" };
  const local = classifyModelSelector(declared.localModels, site.agent, site.model, declared.defaultAgent);
  if (local.kind !== "tier") return { kind: "none" };
  return { kind: "skip", reason: `tier "${local.tier}" is declared only by ${PROJECT_LOCAL_CONFIG_FILE}` };
}

/** The explicit tier shape one selector is rewritten to, and how the report spells it. */
function rewritten(site: ModelSelectorSite, tier: string, effort: string | undefined): SiteDecision {
  const entries: (readonly [string, string])[] = [
    ["agent", site.agent],
    ["tier", tier],
  ];
  if (effort !== undefined) entries.push(["effort", effort]);
  return {
    kind: "rewrite",
    after: spellSelector(entries),
    value: { agent: site.agent, tier, ...(effort === undefined ? {} : { effort }) },
  };
}

/** What one site's selector comes to, against the models its own file declares. */
function decideSite(site: ModelSelectorSite, declared: FileModels): SiteDecision {
  if (declared.blockedReason !== undefined) return { kind: "skip", reason: declared.blockedReason };
  if (site.conflicting) return { kind: "skip", reason: CONFLICT_REASON };
  if (site.model.includes("$")) return { kind: "skip", reason: REFERENCE_REASON };
  const selected = classifyModelSelector(declared.models, site.agent, site.model, declared.defaultAgent);
  if (selected.kind !== "tier") return localTierSkip(site, declared);
  if (selected.viaDefaultAgentFallback) {
    return { kind: "skip", reason: `tier "${selected.tier}" is declared only by the default agent` };
  }
  if (selected.effort !== undefined && site.noEffortSite !== undefined) return noEffortSkip(site, selected.effort);
  return rewritten(site, selected.tier, selected.effort);
}

/** Every selector finding of one file, in site order. */
function classifyFile(doc: Record<string, unknown>, declared: FileModels): FileFindings {
  const lines: string[] = [];
  const replacements: ModelSelectorReplacement[] = [];
  let skips = 0;
  for (const site of findModelSelectorSites(doc)) {
    const before = spellSelector([
      ["agent", site.agent],
      ["model", site.model],
    ]);
    const decision = decideSite(site, declared);
    if (decision.kind === "skip") {
      lines.push(`  ${"skip".padEnd(LABEL_WIDTH)}  ${site.pathText}  ${before}  ${decision.reason}`);
      skips += 1;
    } else if (decision.kind === "rewrite") {
      lines.push(`  ${"rewrite".padEnd(LABEL_WIDTH)}  ${site.pathText}  ${before} -> ${decision.after}`);
      replacements.push({ path: site.path, value: decision.value });
    }
  }
  return { lines, replacements, skips };
}

/** Two-space JSON with the file's final newline, or without it, as the original had. */
function serializeConfig(doc: Record<string, unknown>, original: string): string {
  const body = JSON.stringify(doc, null, 2);
  return original.endsWith("\n") ? `${body}\n` : body;
}

async function writeConfigFileAtomic(path: string, content: string, mode: number): Promise<void> {
  const tmpPath = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    // `mode` is masked by the umask on create, so it is set exactly afterwards
    // and before the rename: the config can hold secrets, and the file that
    // becomes the destination is never readable by anyone the original was not.
    await writeFile(tmpPath, content, { mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Report one file the command could not read, parse or write. */
function reportFailure(run: Migration, display: string, reason: string): void {
  run.failed = true;
  run.deps.writeErr(`error: ${display}: ${reason}\n`);
}

/**
 * Load a target's sibling `config.local.json` ahead of its own turn, so the
 * tier a machine declares there can be told apart from the shared file's
 * (AC-13). A readable regular file or symlink is remembered here (a symlink is
 * only read, never written): an absent or unreadable sibling was reported by
 * the survey and otherwise gets its own turn to report it.
 */
async function loadLocalSibling(target: ConfigTarget, run: Migration): Promise<void> {
  const path = target.localFile;
  if (path === null || run.docs.has(path)) return;
  const kind = (await inspectEntry(path)).kind;
  if (kind !== "file" && kind !== "symlink") return;
  const read = await readConfigFile(path);
  if (read.ok) run.docs.set(path, read.doc);
  else run.failedLayers.add(path);
}

/** The failed layer that leaves a file's tier names unknown, or undefined. */
function blockedLayerOf(target: ConfigTarget, run: Migration): string | undefined {
  const found = [...target.layers, target.localFile].find((path) => path !== null && run.failedLayers.has(path));
  return found ?? undefined;
}

/** Handle one file: read it, classify its selectors, and write it in `--write` mode. */
async function handleTarget(target: ConfigTarget, run: Migration): Promise<void> {
  const display = displayPath(target.path, run.projectRoot);
  const entry = await inspectEntry(target.path);
  if (entry.kind === "unreadable") {
    run.failedLayers.add(target.path);
    return reportFailure(run, display, entry.reason);
  }
  if (entry.kind === "symlink") {
    run.deps.writeOut(`${display}\n  ${"skip".padEnd(LABEL_WIDTH)}  (file)  it is a symlink, never written through\n`);
    // Never write through a symlink, but its declarations still classify every
    // file layered over it — omitting them could rewrite a valid pin into an
    // undeclared tier. A layer that cannot be read fails the run and blocks
    // every file layered over it from being rewritten.
    const read = await readConfigFile(target.path);
    if (!read.ok) {
      run.failedLayers.add(target.path);
      return reportFailure(run, display, read.reason);
    }
    run.docs.set(target.path, read.doc);
    return;
  }
  // An `absent` entry here means the file vanished since the survey; the read
  // below reports it as one more file it could not read.
  const read = await readConfigFile(target.path);
  if (!read.ok) {
    run.failedLayers.add(target.path);
    return reportFailure(run, display, read.reason);
  }
  run.docs.set(target.path, read.doc);
  await loadLocalSibling(target, run);
  const blocked = blockedLayerOf(target, run);
  const merged = mergeLayers(target, run.docs);
  const models = modelsOf(merged);
  if (models === undefined) return reportFailure(run, display, 'its "models" map does not parse');
  const declared: FileModels = {
    models,
    defaultAgent: defaultAgentOf(merged),
    localModels: localModelsOf(target, merged, run.docs),
    blockedReason:
      blocked === undefined
        ? undefined
        : `a layer it merges over could not be read (${displayPath(blocked, run.projectRoot)})`,
  };
  const findings = classifyFile(read.doc, declared);
  if (findings.lines.length === 0) return;
  if (run.write && findings.replacements.length > 0) {
    const doc = applyModelSelectorReplacements(read.doc, findings.replacements);
    try {
      await run.deps.writeFileAtomic(target.path, serializeConfig(doc, read.text), read.mode);
    } catch (err) {
      return reportFailure(run, display, errorMessage(err));
    }
  }
  run.rewrites += findings.replacements.length;
  if (findings.replacements.length > 0) run.files += 1;
  run.skips += findings.skips;
  run.deps.writeOut(`${[display, ...findings.lines].join("\n")}\n`);
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

function printSummary(run: Migration): void {
  if (run.write) {
    run.deps.writeOut(
      `${count(run.rewrites, "selector")} rewritten in ${count(run.files, "file")}, ${run.skips} skipped.\n`,
    );
    return;
  }
  const head = `${count(run.rewrites, "selector")} to rewrite in ${count(run.files, "file")}, ${run.skips} skipped.`;
  run.deps.writeOut(`${head} Dry run: nothing written, use --write to apply.\n`);
  if (run.rewrites > 0) run.deps.writeOut(`${UPGRADE_NOTE}\n`);
}

/**
 * `nax config migrate [-d <dir>] [--write]`
 *
 * @param options - The directory to migrate for, and whether to write
 * @param deps - The streams and the atomic writer (injected in tests)
 * @returns 0 when every file was handled, 1 when any file could not be read, parsed or written
 */
export async function configMigrateCommand(
  options: ConfigMigrateOptions,
  deps: ConfigMigrateDeps = _configMigrateDeps,
): Promise<number> {
  let workdir: string;
  try {
    workdir = validateDirectory(options.dir);
  } catch (err) {
    deps.writeErr(`error: ${errorMessage(err)}\n`);
    return 1;
  }
  const naxDir = findProjectDir(workdir);
  const run: Migration = {
    write: options.write === true,
    docs: new Map(),
    failedLayers: new Set(),
    projectRoot: naxDir === null ? null : dirname(naxDir),
    deps,
    rewrites: 0,
    files: 0,
    skips: 0,
    failed: false,
  };
  const targets = await existingTargets(await surveyCandidates(naxDir, run), run);
  // Each target's layers precede it in the survey, so one pass reads them in order.
  for (const target of targets) await handleTarget(target, run);
  printSummary(run);
  return run.failed ? 1 : 0;
}

/**
 * The directory the migration works in: the parent `config` command's
 * `-d, --dir`, which Commander gives to the parent even when it follows the
 * subcommand name, as `parentDir` in `src/cli/agents-run.ts` does. The fallback
 * is the same bootstrap default the parent declares.
 */
function parentDir(command: Command): string {
  const dir = (command.optsWithGlobals() as { dir?: unknown }).dir;
  return typeof dir === "string" ? dir : process.cwd();
}

/** Add `migrate` to the `config` command. The parent keeps its own `-d, --dir` and display action. */
export function registerConfigMigrateCommand(config: Command, deps: ConfigMigrateDeps = _configMigrateDeps): Command {
  return config
    .command("migrate")
    .description("Rewrite old `{ agent, model: <tier> }` selectors as `{ agent, tier }` in your config files")
    .option("--write", "Apply the rewrites (default is a dry run)", false)
    .action(async (options: { write?: boolean }, command: Command): Promise<void> => {
      const code = await configMigrateCommand({ dir: parentDir(command), write: options.write === true }, deps);
      deps.setExitCode(code);
    });
}
