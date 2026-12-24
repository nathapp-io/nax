/**
 * `nax config migrate` — rewrite the old `{ agent, model: "<tier>" }` selector
 * spelling on disk as the explicit `{ agent, tier, effort? }` shape (US-004).
 *
 * The command reads the same files the loader does — the global `config.json`,
 * `config.local.json` and `profiles/*.json`, the same three under the project's
 * `.nax/`, every `.nax/mono/<package>/config.json` and each such package's
 * `.nax/profiles/*.json` — and classifies the selectors through the converter's
 * module (`findModelSelectorSites`, `classifySelectorSite`), so a site the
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
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { Command } from "commander";
import {
  applyModelSelectorReplacements,
  classifySelectorSite,
  DEFAULT_CONFIG,
  deepMergeConfig,
  defaultAgentOf,
  findModelSelectorSites,
  findProjectDir,
  type ModelSelectorReplacement,
  type ModelSelectorSite,
  type ModelsConfig,
  mergePackageConfig,
  modelsOf,
  PROJECT_LOCAL_CONFIG_FILE,
  validateDirectory,
} from "@/config";
import {
  _configMigrateFileDeps,
  type ConfigDocument,
  type ConfigTarget,
  readConfigFile,
  surveyCandidates,
} from "./config-migrate-files";

/** Printed on a dry run that found something to rewrite (AC-23). */
const UPGRADE_NOTE = "Upgrade every nax that shares these files first: older versions cannot read the tier spelling.";

/** The selector shape the schema refuses but the migration only reports (AC-17). */
const CONFLICT_REASON = 'it holds "model" together with "tier" or "effort"';

/** A `$` in the value is a reference the command does not resolve (AC-16). */
const REFERENCE_REASON = 'its "model" holds a "$" reference, so it is not resolved here';

/** The label column of a finding line, as wide as `rewrite`. */
const LABEL_WIDTH = 7;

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

export const _configMigrateDeps = {
  ..._configMigrateFileDeps,
  writeOut: (text: string): void => {
    process.stdout.write(text);
  },
  writeErr: (text: string): void => {
    process.stderr.write(text);
  },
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

/** Packages inherit a parsed root map even for `models: null`; only profiles deep-merge over that map. */
function mergePackageLayer(root: Record<string, unknown>, doc: Record<string, unknown>): Record<string, unknown> {
  const models = modelsOf(root, DEFAULT_CONFIG.models);
  if (!models) return root;
  // The loader merges the package's map unparsed, so a legacy flat map declares no tier here either.
  const merged = mergePackageConfig({ ...DEFAULT_CONFIG, models }, { models: doc.models as ModelsConfig });
  return { ...deepMergeConfig<Record<string, unknown>>(root, doc), models: merged.models };
}

/** `loadProfile` settles a project profile's nulls against the global one, before any config layer. */
function layerDocument(
  { path, base }: ConfigTarget["layers"][number],
  docs: ReadonlyMap<string, Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const doc = docs.get(path);
  return doc && base ? deepMergeConfig<Record<string, unknown>>(docs.get(base) ?? {}, doc) : doc;
}

/** Replay the same ordered layers twice: shared declarations authorize, machine-local ones only veto. */
function mergeLayers(
  target: ConfigTarget,
  docs: ReadonlyMap<string, Record<string, unknown>>,
  includeLocals: boolean,
): Record<string, unknown> {
  let merged: Record<string, unknown> = { models: DEFAULT_CONFIG.models };
  for (const layer of target.layers) {
    const doc = layerDocument(layer, docs);
    const local = layer.local && (includeLocals || layer.local === target.path) ? docs.get(layer.local) : undefined;
    // Global files merge with each other before defaults; project-local is a separate overlay.
    if (layer.kind === "global" && doc && local) {
      merged = deepMergeConfig(merged, deepMergeConfig(doc, local));
    } else if (layer.kind === "package" && doc) {
      merged = mergePackageLayer(merged, doc);
    } else {
      if (doc) merged = deepMergeConfig(merged, doc);
      if (local) merged = deepMergeConfig(merged, local);
    }
  }
  return merged;
}

/** Use the same schema defaults as the loader after a null reset. */
function declarations(config: Record<string, unknown>) {
  const models = modelsOf(config, DEFAULT_CONFIG.models);
  return models && { models, defaultAgent: defaultAgentOf(config) };
}

/** Stands in for a selector's `model` during a merge. NUL cannot occur in a real model id. */
const choiceMarker = (site: ModelSelectorSite): string => `\0${site.pathText}`;

/**
 * What the machine-local overlays make of this file's selectors. Each `model` is
 * replaced by a marker before the merge, so a marker that survives proves the
 * local config still uses this file's choice, and under which agent. Comparing
 * model names cannot: an overlay may replace the choice with the same name.
 */
function localContext(target: ConfigTarget, docs: Migration["docs"], doc: Record<string, unknown>) {
  if (!target.layers.some(({ local }) => local && local !== target.path && docs.has(local))) return;
  const marked = applyModelSelectorReplacements(
    doc,
    findModelSelectorSites(doc).map((site) => ({
      path: site.path,
      value: { ...site.original, model: choiceMarker(site) },
    })),
  );
  const effective = mergeLayers(target, new Map(docs).set(target.path, marked), true);
  const declared = declarations(effective);
  if (!declared) return;
  const agents = new Map(findModelSelectorSites(effective).map((site) => [site.model, site.agent]));
  return { ...declared, agents };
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
  readonly local: ReturnType<typeof localContext>;
  /** Set when a layer could not be read, so no selector of this file may be rewritten. */
  readonly blockedReason: string | undefined;
}

/** The explicit tier shape one selector is rewritten to, and how the report spells it. */
function rewritten(site: ModelSelectorSite, tier: string, effort: string | undefined): SiteDecision {
  const choice: [string, string][] = [["tier", tier]];
  if (effort !== undefined) choice.push(["effort", effort]);
  // Replace the choice in place, preserving ignored keys without printing them.
  const entries = Object.entries(site.original).flatMap<[string, unknown]>((entry) =>
    entry[0] === "model" ? choice : [entry],
  );
  return {
    kind: "rewrite",
    after: spellSelector([["agent", site.agent], ...choice]),
    value: Object.fromEntries(entries),
  };
}

/** What one site's selector comes to, against the models its own file declares. */
function decideSite(site: ModelSelectorSite, declared: FileModels): SiteDecision {
  if (declared.blockedReason !== undefined) return { kind: "skip", reason: declared.blockedReason };
  if (site.conflicting) return { kind: "skip", reason: CONFLICT_REASON };
  if (site.model.includes("$")) return { kind: "skip", reason: REFERENCE_REASON };
  const selected = classifySelectorSite(site, declared);
  // An agent-only overlay inherits this choice but can change what it means. One
  // that replaces the choice has no say in how this file spells its own.
  const localAgent = declared.local?.agents.get(choiceMarker(site));
  const local =
    declared.local && localAgent !== undefined
      ? classifySelectorSite({ agent: localAgent, model: site.model }, declared.local)
      : undefined;
  if (selected.kind !== "tier") {
    if (local?.kind !== "tier") return { kind: "none" };
    return { kind: "skip", reason: `tier "${local.tier}" is declared only by ${PROJECT_LOCAL_CONFIG_FILE}` };
  }
  if (selected.viaDefaultAgentFallback) {
    return { kind: "skip", reason: `tier "${selected.tier}" is declared only by the default agent` };
  }
  if (local && (local.kind !== "tier" || local.viaDefaultAgentFallback)) {
    return {
      kind: "skip",
      reason: `with ${PROJECT_LOCAL_CONFIG_FILE}, ${localAgent} does not declare tier "${selected.tier}"`,
    };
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

/** Report one file the command could not read, parse or write. */
function reportFailure(run: Migration, display: string, reason: string): void {
  run.failed = true;
  run.deps.writeErr(`error: ${display}: ${reason}\n`);
}

/** The failed layer that leaves a file's tier names unknown, or undefined. */
function blockedLayerOf(target: ConfigTarget, run: Migration): string | undefined {
  for (const { path, local, base } of target.layers) {
    if (base && run.failedLayers.has(base)) return base;
    if (run.failedLayers.has(path)) return path;
    if (local && run.failedLayers.has(local)) return local;
  }
}

type SurveyedTarget = { target: ConfigTarget; file: ConfigDocument | "symlink" };

/** Read all layers before classifying, including each shared file's local sibling. */
async function readTargets(naxDir: string | null, run: Migration): Promise<SurveyedTarget[]> {
  const survey = {
    deps: run.deps,
    failure(path: string, reason: string) {
      run.failedLayers.add(path);
      reportFailure(run, displayPath(path, run.projectRoot), reason);
    },
  };
  const targets: SurveyedTarget[] = [];
  for (const target of await surveyCandidates(naxDir, survey)) {
    if (run.docs.has(target.path)) continue;
    const read = await readConfigFile(target.path, survey);
    if (!read) continue;
    if (read.document) run.docs.set(target.path, read.document.doc);
    if (read.symlink) targets.push({ target, file: "symlink" });
    else if (read.document) targets.push({ target, file: read.document });
  }
  return targets;
}

async function handleTarget({ target, file }: SurveyedTarget, run: Migration): Promise<void> {
  const display = displayPath(target.path, run.projectRoot);
  if (file === "symlink") {
    run.deps.writeOut(`${display}\n  ${"skip".padEnd(LABEL_WIDTH)}  (file)  it is a symlink, never written through\n`);
    return;
  }
  const blocked = blockedLayerOf(target, run);
  const shared = declarations(mergeLayers(target, run.docs, false));
  if (!shared) return reportFailure(run, display, 'its "models" map does not parse');
  const declared: FileModels = {
    ...shared,
    local: localContext(target, run.docs, file.doc),
    blockedReason:
      blocked === undefined
        ? undefined
        : `a layer it merges over could not be read (${displayPath(blocked, run.projectRoot)})`,
  };
  const findings = classifyFile(file.doc, declared);
  if (findings.lines.length === 0) return;
  if (run.write && findings.replacements.length > 0) {
    const doc = applyModelSelectorReplacements(file.doc, findings.replacements);
    try {
      await run.deps.writeFileAtomic(target.path, serializeConfig(doc, file.text), file.mode);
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
  const targets = await readTargets(naxDir, run);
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
