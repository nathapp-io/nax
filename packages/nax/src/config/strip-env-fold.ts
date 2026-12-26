import type { NaxConfig } from "./schema";

/** Append every quality.extraStripEnvVars entry that quality.stripEnvVars lacks. Never mutates its input. */
export function foldExtraStripEnvVars(config: NaxConfig): NaxConfig {
  const stripEnvVars = [...config.quality.stripEnvVars];
  const seen = new Set(stripEnvVars);
  for (const name of config.quality.extraStripEnvVars) {
    if (!seen.has(name)) {
      stripEnvVars.push(name);
      seen.add(name);
    }
  }
  return { ...config, quality: { ...config.quality, stripEnvVars } };
}
