import { DEFAULT_GATEWAY_KEY_ENV } from "@nathapp/nax-agent";
import type { NaxConfig } from "./schema";

/**
 * Append every `quality.extraStripEnvVars` entry that `quality.stripEnvVars`
 * lacks, plus the gateway key variable when a gateway is set — agent commands
 * must not see the gateway key, as they do not see `ANTHROPIC_API_KEY`.
 * Never mutates its input.
 */
export function foldExtraStripEnvVars(config: NaxConfig): NaxConfig {
  const stripEnvVars = [...config.quality.stripEnvVars];
  const seen = new Set(stripEnvVars);
  const append = (name: string): void => {
    if (!seen.has(name)) {
      stripEnvVars.push(name);
      seen.add(name);
    }
  };
  for (const name of config.quality.extraStripEnvVars) append(name);
  const gateway = config.agent?.native?.gateway;
  if (gateway !== undefined) append(gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV);
  return { ...config, quality: { ...config.quality, stripEnvVars } };
}
