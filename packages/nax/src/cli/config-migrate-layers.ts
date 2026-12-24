/** Replays the config loader's layer order for `nax config migrate`. */
import {
  DEFAULT_CONFIG,
  deepMergeConfig,
  type ModelsConfig,
  mergePackageConfig,
  modelsOf,
  PROJECT_LOCAL_CONFIG_FILE,
  parseProfileList,
} from "@/config";
import type { ConfigLayer, ConfigTarget } from "./config-migrate-files";

type RawConfig = Record<string, unknown>;
type Docs = ReadonlyMap<string, RawConfig>;

/** Packages inherit a parsed root map even for `models: null`; only profiles deep-merge over that map. */
function mergePackageLayer(root: RawConfig, doc: RawConfig): RawConfig {
  const models = modelsOf(root, DEFAULT_CONFIG.models);
  if (!models) return root;
  // The loader merges the package's map unparsed, so a legacy flat map declares no tier here either.
  const merged = mergePackageConfig({ ...DEFAULT_CONFIG, models }, { models: doc.models as ModelsConfig });
  return { ...deepMergeConfig<RawConfig>(root, doc), models: merged.models };
}

/** `loadProfile` settles a project profile's nulls against the global one, before any config layer. */
function layerDocument({ path, base }: ConfigLayer, docs: Docs): RawConfig | undefined {
  const doc = docs.get(path);
  if (base === undefined) return doc;
  // Merged even over nothing: that is what consumes the profile's own nulls.
  return doc ? deepMergeConfig<RawConfig>(docs.get(base) ?? {}, doc) : docs.get(base);
}

/**
 * Merge layers in the loader's order. Without `includeLocals` only the shared
 * files count, plus `targetPath` itself when that is a machine-local file.
 */
export function mergeLayers(
  layers: readonly ConfigLayer[],
  docs: Docs,
  targetPath: string,
  includeLocals: boolean,
): RawConfig {
  let merged: RawConfig = { models: DEFAULT_CONFIG.models };
  for (const layer of layers) {
    const doc = layerDocument(layer, docs);
    const local = layer.local && (includeLocals || layer.local === targetPath) ? docs.get(layer.local) : undefined;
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

/** The profile names a document selects, or none when it leaves the choice to a lower file. */
function namesIn(doc: RawConfig | undefined): string[] {
  const { profile } = doc ?? {};
  if (typeof profile !== "string" && !Array.isArray(profile)) return [];
  return parseProfileList(profile).filter((name) => name !== "default");
}

/** The profiles a scope's config files name, in `resolveProfileNames` order for the root scope. */
function namedProfiles(scope: readonly ConfigLayer[], docs: Docs, includeLocals: boolean): ConfigLayer[] {
  const last = scope.at(-1);
  if (!last?.profiles) return [];
  const { dir, baseDir } = last.profiles;
  const names = [...scope]
    .reverse()
    // The global `config.local.json` never selects a profile.
    .flatMap(({ kind, path, local }) => (includeLocals && kind === "project" && local ? [local, path] : [path]))
    .map((path) => namesIn(docs.get(path)))
    .find((chain) => chain.length > 0);
  return (names ?? []).map((name) => ({
    kind: "profile",
    path: `${dir}/${name}.json`,
    base: baseDir && `${baseDir}/${name}.json`,
  }));
}

/**
 * The layers a load would apply around this target, with the profiles that the
 * config files name. A target that is itself a profile joins the chain naming
 * it, and otherwise replaces that chain, as `--profile` does.
 */
function loadedLayers(target: ConfigTarget, docs: Docs, includeLocals: boolean): ConfigLayer[] {
  const own = target.layers.find(({ kind }) => kind === "profile");
  const pkg = target.layers.find(({ kind }) => kind === "package");
  const root = target.layers.filter(({ kind }) => kind === "global" || kind === "project");
  const chain = (scope: readonly ConfigLayer[], profile: ConfigLayer | undefined): ConfigLayer[] => {
    const named = namedProfiles(scope, docs, includeLocals);
    return !profile || named.some(({ path }) => path === profile.path) ? named : [profile];
  };
  if (!pkg) return [...root, ...chain(root, own)];
  return [...root, ...chain(root, undefined), pkg, ...chain([pkg], own)];
}

/** One way the target can be loaded: the layers that apply, and what to call them in a report. */
export interface LoadView {
  readonly layers: readonly ConfigLayer[];
  readonly includeLocals: boolean;
  readonly source: string;
}

/**
 * Every way a target is loaded beyond its own shared layers: with this machine's
 * overlays but no named profile (`--profile` replaces it), as a machine without
 * local files loads it, and as this machine loads it. They stay separate because
 * one can hide what another shows, and a rewrite must be safe in all of them.
 */
export function loadViews(target: ConfigTarget, docs: Docs): LoadView[] {
  const hasLocal = target.layers.some(({ local }) => local && local !== target.path && docs.has(local));
  const shared = loadedLayers(target, docs, false);
  const here = loadedLayers(target, docs, true);
  const named = "the profile a config names";
  return [
    ...(hasLocal ? [{ layers: target.layers, includeLocals: true, source: PROJECT_LOCAL_CONFIG_FILE }] : []),
    ...(shared.length > target.layers.length ? [{ layers: shared, includeLocals: false, source: named }] : []),
    ...(here.length > target.layers.length ? [{ layers: here, includeLocals: true, source: named }] : []),
  ];
}
