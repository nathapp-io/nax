/**
 * Native-credential check.
 *
 * With `native` the built-in default agent, an unconfigured install dispatches
 * to the built-in `models.native` map. The run-start check
 * (NativeAgentAdapter.hasCredentials) deliberately accepts ANY provider's
 * credential, because it has no provider to ask about. So an install holding
 * only another provider's key passed setup and then failed its first request.
 * This names the providers the default agent's tier map actually uses and
 * reports those with no credential at all.
 *
 * Two callers: `setupRun` throws on a non-empty result (precheck is opt-in, so
 * the run path cannot rely on it), and the `native-credentials` precheck blocker
 * reports it under `nax precheck`.
 *
 * Scope: the default agent's root config only. Pins, fallback rungs and
 * per-package overrides that reach native are left to the request-time auth
 * error, which is already mapped and handled. Providers declared under
 * `agent.native.catalogOverrides` are skipped: an override can carry its own
 * auth (headers) or need none (a local baseUrl), and pi's ambient probe knows
 * neither.
 *
 * US-011: with `agent.native.gateway` set, the providers it routes authenticate
 * with the gateway key, so the probe is asked with the gateway and a routed
 * provider's own stored entry does not satisfy it. Those entries name the
 * gateway key variable instead of suggesting `nax auth login`.
 *
 * With `gateway.fallback: "direct"` a routed provider's own credential is read
 * after all, once the gateway cannot be reached. `checkGatewayFallbackCredentials`
 * warns about the ones that have none; the run itself can still go ahead.
 */

import {
  DEFAULT_GATEWAY_KEY_ENV,
  isGatewayRouted,
  NATIVE_AGENT,
  type NativeGatewayOptions,
  nativeTierProviders,
  providersWithoutCredentials,
} from "@nathapp/nax-agent";
import { resolveDefaultAgent } from "../agents";
import type { ProviderCatalogOverride } from "../config/schema-types";
import type { PrecheckConfig } from "../config/selectors";
import { NaxError } from "../errors";
import type { Check } from "./types";

const CHECK_NAME = "native-credentials";
const FALLBACK_CHECK_NAME = "gateway-fallback";

/** Test seam. */
export const _nativeCredentialDeps = { providersWithoutCredentials, nativeTierProviders };

/**
 * A provider with no credential, and the `models.native` tiers that use it.
 *
 * `gatewayKeyEnv` is present only when `agent.native.gateway` routes the
 * provider: its requests authenticate with the gateway key, so the variable
 * named here (and the `gateway` credential) is what the operator sets — the
 * provider's own credential is never read (US-011).
 */
export interface MissingNativeCredential {
  readonly provider: string;
  readonly tiers: readonly string[];
  readonly gatewayKeyEnv?: string;
}

/** Empty when the default agent is not native or every provider has a credential. */
export async function findMissingNativeCredentials(config: PrecheckConfig): Promise<MissingNativeCredential[]> {
  if (resolveDefaultAgent(config) !== NATIVE_AGENT) return [];
  const byProvider = _nativeCredentialDeps.nativeTierProviders(config);
  if (byProvider.size === 0) return [];
  const gateway = config.agent?.native?.gateway;
  const missing = await _nativeCredentialDeps.providersWithoutCredentials([...byProvider.keys()], gateway);
  return missing.map((provider) => withGatewayKeyEnv(gateway, provider, byProvider.get(provider) ?? []));
}

/** A routed provider's entry names the variable the gateway key comes from. */
function withGatewayKeyEnv(
  gateway: NativeGatewayOptions | undefined,
  provider: string,
  tiers: string[],
): MissingNativeCredential {
  if (gateway === undefined || !isGatewayRouted(gateway, provider)) return { provider, tiers };
  return { provider, tiers, gatewayKeyEnv: gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV };
}

/** "deepseek (models.native.fast, models.native.powerful)" */
function describeUse(provider: string, tiers: readonly string[]): string {
  return `${provider} (${tiers.map((tier) => `models.native.${tier}`).join(", ")})`;
}

/** One actionable sentence naming each missing provider, its tiers, and the fixes. */
export function describeMissingNativeCredentials(missing: readonly MissingNativeCredential[]): string {
  const uses = missing.map(({ provider, tiers }) => describeUse(provider, tiers)).join("; ");
  const fixes = missing.map(describeFix).join(" ");
  return (
    `The default native agent needs a credential for ${uses}, but none is stored or in the environment. ` +
    `${fixes} Point models.native at a provider you have credentials for, or set agent.default "claude" to use an ACP agent.`
  );
}

/**
 * How to supply the credential for one missing provider. A provider the gateway
 * routes is paid for with the gateway key, so `nax auth login <provider>` would
 * store a credential no routed request reads (US-011).
 */
function describeFix({ provider, gatewayKeyEnv }: MissingNativeCredential): string {
  if (gatewayKeyEnv !== undefined) {
    return (
      `The gateway routes "${provider}": set the gateway key as the credential id "gateway" ` +
      `or in the ${gatewayKeyEnv} environment variable.`
    );
  }
  return `Run nax auth login ${provider} or set the ${provider} API key environment variable.`;
}

/**
 * A credential fault the store refused the run for, as an actionable blocker.
 *
 * The code is the part a user acts on — `CREDENTIAL_HELPER_FAILED` names a
 * broken helper, `CREDENTIAL_CHANGED` a credential that moved under the run —
 * and the message is nax's own, which names the provider without ever carrying
 * the credential (US-004 AC8).
 */
function describeCredentialFault(error: NaxError): string {
  return (
    `The default native agent's credentials could not be read (${error.code}): ${error.message} ` +
    `Fix the credential source, or set agent.default "claude" to use an ACP agent.`
  );
}

export async function checkNativeCredentials(config: PrecheckConfig): Promise<Check> {
  try {
    const missing = await findMissingNativeCredentials(config);
    if (missing.length === 0) {
      return { name: CHECK_NAME, tier: "blocker", passed: true, message: "native default agent credentials found" };
    }
    return { name: CHECK_NAME, tier: "blocker", passed: false, message: describeMissingNativeCredentials(missing) };
  } catch (error) {
    // US-004: `providersWithoutCredentials` now surfaces a helper failure, a
    // malformed helper reply or a refused credential change instead of
    // swallowing every read error to []. Throwing here would take the whole
    // report down with it — `runPrecheck` / `runEnvironmentPrecheck` await each
    // check bare, so neither the human walk nor the --json document is printed.
    // Reporting it as the failed blocker it already is keeps both the refusal
    // (a failed blocker stops the run, as the setupRun throw does) and the
    // report. A non-NaxError is a bug, not a credential condition, and still
    // propagates.
    if (!(error instanceof NaxError)) throw error;
    return { name: CHECK_NAME, tier: "blocker", passed: false, message: describeCredentialFault(error) };
  }
}

function fallbackWarning(message: string): Check {
  return { name: FALLBACK_CHECK_NAME, tier: "warning", passed: false, message: `[${FALLBACK_CHECK_NAME}] ${message}` };
}

/**
 * Overrides that bring their own auth (`authEnv`, `headers`) or name a host that may need none.
 * One that only adds model ids still needs the provider's ordinary credential.
 */
function providersWithOwnAuthOrHost(overrides: readonly ProviderCatalogOverride[]): Set<string> {
  const own = overrides.filter((o) => o.authEnv !== undefined || o.headers !== undefined || o.baseUrl !== undefined);
  return new Set(own.map((override) => override.provider));
}

/**
 * Routed providers a direct fallback request could not authenticate. A warning:
 * nothing is wrong while the gateway answers.
 */
export async function checkGatewayFallbackCredentials(config: PrecheckConfig): Promise<Check[]> {
  const native = config.agent?.native;
  const gateway = native?.gateway;
  if (gateway?.fallback !== "direct" || resolveDefaultAgent(config) !== NATIVE_AGENT) return [];
  const selfReliant = providersWithOwnAuthOrHost(native?.catalogOverrides ?? []);
  const byProvider = _nativeCredentialDeps.nativeTierProviders(config);
  const routed = [...byProvider.keys()].filter((id) => isGatewayRouted(gateway, id) && !selfReliant.has(id));
  if (routed.length === 0) return [];
  try {
    // Without the gateway argument: with it, the gateway key would count as the credential.
    const missing = await _nativeCredentialDeps.providersWithoutCredentials(routed);
    if (missing.length === 0) return [];
    const uses = missing.map((provider) => describeUse(provider, byProvider.get(provider) ?? [])).join("; ");
    const fixes = missing.map((provider) => describeFix({ provider, tiers: [] })).join(" ");
    return [
      fallbackWarning(
        `agent.native.gateway.fallback is "direct", but there is no credential for ${uses}. ` +
          `Requests to it will fail whenever the gateway cannot be reached. ${fixes}`,
      ),
    ];
  } catch (error) {
    if (!(error instanceof NaxError)) throw error;
    return [
      fallbackWarning(`The credentials a direct fallback needs could not be read (${error.code}): ${error.message}`),
    ];
  }
}
