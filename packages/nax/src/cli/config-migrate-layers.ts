/** Replays the config loader's layer order for `nax config migrate`. */
import {
  DEFAULT_CONFIG,
  deepMergeConfig,
  type ModelsConfig,
  mergePackageConfig,
  modelsOf,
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
function namedProfiles(scope: readonly ConfigLayer[], docs: Docs): ConfigLayer[] {
  const last = scope.at(-1);
  if (!last?.profiles) return [];
  const { dir, baseDir } = last.profiles;
  const names = [...scope]
    .reverse()
    // The global `config.local.json` never selects a profile.
    .flatMap(({ kind, path, local }) => (kind === "project" && local ? [local, path] : [path]))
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
export function loadedLayers(target: ConfigTarget, docs: Docs): ConfigLayer[] {
  const own = target.layers.find(({ kind }) => kind === "profile");
  const pkg = target.layers.find(({ kind }) => kind === "package");
  const root = target.layers.filter(({ kind }) => kind === "global" || kind === "project");
  const chain = (scope: readonly ConfigLayer[], profile: ConfigLayer | undefined): ConfigLayer[] => {
    const named = namedProfiles(scope, docs);
    return !profile || named.some(({ path }) => path === profile.path) ? named : [profile];
  };
  if (!pkg) return [...root, ...chain(root, own)];
  return [...root, ...chain(root, undefined), pkg, ...chain([pkg], own)];
}
