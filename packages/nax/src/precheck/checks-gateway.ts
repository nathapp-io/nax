/**
 * Gateway precheck warnings (US-011).
 *
 * `agent.native.gateway` sends native provider requests to one host. Two facts
 * about the setting are worth a warning before a run bills anything: no gateway
 * key is available (every routed request would fail its auth check), and
 * `providers` lists `openai-codex` (never routed — its requests still go
 * direct, `isGatewayRouted` in `@nathapp/nax-agent`). A key lookup that throws
 * is a warning too, naming the error code: the report completes and the
 * operator still sees the fault.
 */

import { DEFAULT_GATEWAY_KEY_ENV, hasGatewayKey, type NativeGatewayOptions } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { NaxError } from "@/errors";
import type { Check } from "./types";

/** The provider id the gateway never routes: its own protocol is not proxied. */
const UNROUTED_PROVIDER = "openai-codex";

const UNROUTED_PROVIDER_MESSAGE =
  `agent.native.gateway.providers lists "${UNROUTED_PROVIDER}", which is never routed through the gateway — ` +
  `its requests still go directly to the provider with its own credential.`;

const CHECK_NAME = "gateway";

/**
 * Injectable seam — tests drive the key lookup's three outcomes (available,
 * missing, throwing) without a credential store.
 */
export const _gatewayCheckDeps = { hasGatewayKey };

/** `[]` when no gateway is set; otherwise the warning checks the setting earns. */
export async function checkGateway(gateway: NativeGatewayOptions | undefined): Promise<Check[]> {
  if (gateway === undefined) return [];
  const checks: Check[] = [];
  const keyMessage = await gatewayKeyWarning(gateway);
  if (keyMessage !== undefined) checks.push(warning(keyMessage));
  if (gateway.providers?.includes(UNROUTED_PROVIDER) === true) checks.push(warning(UNROUTED_PROVIDER_MESSAGE));
  return checks;
}

function warning(message: string): Check {
  return { name: CHECK_NAME, tier: "warning", passed: false, message: `[${CHECK_NAME}] ${message}` };
}

/** Why no routed request can authenticate, or undefined when the key lookup answered "yes". */
async function gatewayKeyWarning(gateway: NativeGatewayOptions): Promise<string | undefined> {
  const keyEnv = gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV;
  let available: boolean;
  try {
    available = await _gatewayCheckDeps.hasGatewayKey(gateway);
  } catch (error) {
    const code = error instanceof NaxError ? error.code : errorMessage(error);
    return (
      `The gateway key lookup failed (${code}): ${errorMessage(error)} ` +
      `Requests routed to ${gateway.url} cannot authenticate until the key can be read.`
    );
  }
  if (available) return undefined;
  return (
    `No gateway key is available — every request agent.native.gateway routes to ${gateway.url} will fail its ` +
    `authentication check. Store the gateway key under the credential id "gateway" or set the ${keyEnv} ` +
    `environment variable.`
  );
}
