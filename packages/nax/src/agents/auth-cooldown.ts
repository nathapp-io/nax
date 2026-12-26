/** Provider-scoped native auth retirement and credential-change recovery. */
import {
  type AuthStamp,
  DEFAULT_GATEWAY_KEY_ENV,
  GATEWAY_CREDENTIAL_ID,
  isGatewayRouted,
  type NativeGatewayOptions,
  type StoredEntry,
} from "@nathapp/nax-agent";
import { DEFAULT_AGENT_NAME } from "@/config";
import type { ModelDef } from "@/config/schema-types";
import type { AdapterFailure } from "@/context/engine";
import { type AuthReloginNotice, authReloginHint, authUnreadableHint } from "./auth-relogin";
import { providerOf } from "./cooldown-provider";
import type { CooldownStore } from "./cooldown-store";
import type { LoggerLike } from "./manager-types";

/** `readFailed`: the credential could not be read, so any later successful read recovers it. */
export type AuthCooldownStamp = { providerId: string; fingerprint?: string; readFailed?: true };

export interface AuthCooldownDeps {
  now(): number;
  listStoredProviders(): Promise<StoredEntry[]>;
  servedAuth(providerId: string): AuthStamp | undefined;
  readCredential(providerId: string): Promise<void>;
}

/** The credential id a provider's auth is read from: the gateway credential when the provider is routed. */
export function credentialIdFor(gateway: NativeGatewayOptions | undefined, providerId: string): string {
  return gateway !== undefined && isGatewayRouted(gateway, providerId) ? GATEWAY_CREDENTIAL_ID : providerId;
}

function gatewayReloginHint({ providerId, readFailed }: AuthCooldownStamp, gateway: NativeGatewayOptions): string {
  if (readFailed) {
    return `Gateway key for ${providerId} could not be read. Check the "${GATEWAY_CREDENTIAL_ID}" credential and its helper.`;
  }
  return `Gateway key was rejected for ${providerId}. Replace the "${GATEWAY_CREDENTIAL_ID}" credential with nax auth import, or update ${gateway.keyEnv ?? DEFAULT_GATEWAY_KEY_ENV}.`;
}

export function authStampFor(
  agent: string,
  reason: AdapterFailure,
  modelId: string | undefined,
  deps: Pick<AuthCooldownDeps, "servedAuth">,
  gateway?: NativeGatewayOptions,
): AuthCooldownStamp | undefined {
  if (agent !== DEFAULT_AGENT_NAME || reason.outcome !== "fail-auth") return undefined;
  const providerId = providerOf(modelId);
  if (!providerId) return undefined;
  const auth = reason.auth === undefined ? deps.servedAuth(credentialIdFor(gateway, providerId)) : reason.auth;
  return { providerId, fingerprint: auth?.fingerprint, ...(reason.authReadFailed ? { readFailed: true } : {}) };
}

export function authModelOf(modelDef: ModelDef | undefined): string | undefined {
  return modelDef ? `${modelDef.provider}/${modelDef.model}` : undefined;
}

/** Environment gateway keys have no comparable identity; a retained store stamp cannot recover them. */
function canRefreshAuth(credentialId: string, stamp: AuthCooldownStamp): boolean {
  return credentialId === stamp.providerId || stamp.fingerprint !== undefined || stamp.readFailed === true;
}

/** Called after a successful read: is the fault behind `stamp` gone? */
function hasRecovered(stamp: AuthCooldownStamp, current: string | undefined): boolean {
  return stamp.readFailed === true || (current !== undefined && current !== stamp.fingerprint);
}

/** Run-scoped claims are made before credential metadata is read. */
export class AuthReloginTracker {
  private readonly _claimed = new Set<string>();
  private readonly _order = new Set<string>();
  private readonly _pending = new Map<string, symbol>();
  private readonly _notices = new Map<string, { notice: AuthReloginNotice; stamp: AuthCooldownStamp }>();

  async report(
    agent: string,
    failure: AdapterFailure | undefined,
    modelId: string | undefined,
    deps: AuthCooldownDeps,
    logger: LoggerLike,
    gateway?: NativeGatewayOptions,
  ): Promise<void> {
    if (!failure) return;
    const stamp = authStampFor(agent, failure, modelId, deps, gateway);
    if (!stamp) return;
    const { providerId, fingerprint } = stamp;
    const key = JSON.stringify([providerId, fingerprint]);
    // A failed read recovers on its own, so it claims nothing for the run and never displaces a live notice.
    // A key rejected again does replace a failed-read notice, or that notice would hide the rejection.
    const claimed = this._claimed.has(key) && !this._notices.get(providerId)?.stamp.readFailed;
    if (stamp.readFailed ? this._order.has(providerId) : claimed) return;
    if (!stamp.readFailed) this._claimed.add(key);
    this._order.add(providerId);
    const report = Symbol();
    this._pending.set(providerId, report);
    const credentialId = credentialIdFor(gateway, providerId);
    let credential: StoredEntry | undefined;
    try {
      credential = (await deps.listStoredProviders()).find((entry) => entry.providerId === credentialId);
    } catch (error) {
      // Metadata failure must not hide the actionable fallback hint.
      logger.debug?.("agent-manager", "[auth-cooldown] Credential metadata read failed; using the generic hint", {
        providerId,
        error: String(error),
      });
    }
    if (this._pending.get(providerId) !== report) return;
    const message =
      gateway !== undefined && credentialId !== providerId
        ? gatewayReloginHint(stamp, gateway)
        : stamp.readFailed
          ? authUnreadableHint(providerId)
          : authReloginHint(providerId, credential, deps.now());
    logger.warn("agent-manager", message, {
      storyId: "_agent",
      agent,
      providerId,
      ...(credential ? { kind: credential.kind, expires: credential.expires } : {}),
    });
    this._notices.set(providerId, { notice: { providerId, agent, message }, stamp });
  }

  notices(): readonly AuthReloginNotice[] {
    return [...this._order].flatMap((providerId) => {
      const entry = this._notices.get(providerId);
      return entry ? [entry.notice] : [];
    });
  }
  stamps(): readonly AuthCooldownStamp[] {
    return [...this._notices.values()].map(({ stamp }) => stamp);
  }
  drop(providerId: string): void {
    this._notices.delete(providerId);
    this._order.delete(providerId);
    this._pending.delete(providerId);
  }
  clear(): void {
    this._notices.clear();
    this._claimed.clear();
    this._order.clear();
    this._pending.clear();
  }
}

export async function refreshAuthCooldowns(
  store: CooldownStore,
  tracker: AuthReloginTracker,
  deps: AuthCooldownDeps,
  logger: LoggerLike,
  gateway?: NativeGatewayOptions,
): Promise<void> {
  const cooldowns = store.authCooldowns();
  for (const { key, agent, auth } of cooldowns) {
    const { providerId, fingerprint: previousFingerprint } = auth;
    let fingerprint: string | undefined;
    const credentialId = credentialIdFor(gateway, providerId);
    if (!canRefreshAuth(credentialId, auth)) continue;
    try {
      await deps.readCredential(credentialId);
      fingerprint = deps.servedAuth(credentialId)?.fingerprint;
    } catch (error) {
      logger.debug?.("agent-manager", "[auth-cooldown] Credential read failed; keeping cooldown", {
        providerId,
        error: String(error),
      });
      continue;
    }
    if (!hasRecovered(auth, fingerprint)) continue;
    if (!store.release(key)) continue;
    tracker.drop(providerId);
    const cause = auth.readFailed ? "readable again" : "changed";
    logger.info("agent-manager", `Credential ${cause} for ${providerId} — ${agent} available again`, {
      storyId: "_agent",
      agent,
      providerId,
      previousFingerprint,
      fingerprint,
    });
  }
  const parked = new Set(cooldowns.map(({ auth }) => auth.providerId));
  for (const stamp of tracker.stamps()) {
    const { providerId } = stamp;
    if (parked.has(providerId)) continue;
    const credentialId = credentialIdFor(gateway, providerId);
    if (!canRefreshAuth(credentialId, stamp)) continue;
    try {
      await deps.readCredential(credentialId);
      const current = deps.servedAuth(credentialId)?.fingerprint;
      if (hasRecovered(stamp, current)) tracker.drop(providerId);
    } catch (error) {
      logger.debug?.("agent-manager", "[auth-cooldown] Credential read failed; keeping notice", {
        providerId,
        error: String(error),
      });
    }
  }
}

/** Binds the store, injectable credential access, and notice tracker. */
export class AuthCoordinator {
  private readonly _tracker = new AuthReloginTracker();
  constructor(
    private readonly _store: CooldownStore,
    private readonly _deps: AuthCooldownDeps,
    private readonly _logger: LoggerLike,
    private readonly _gateway?: NativeGatewayOptions,
  ) {}

  stampFor(agent: string, reason: AdapterFailure, modelId: string | undefined): AuthCooldownStamp | undefined {
    return authStampFor(agent, reason, modelId, this._deps, this._gateway);
  }

  reportAuthFailure(agent: string, failure: AdapterFailure | undefined, modelId: string | undefined): Promise<void> {
    return this._tracker.report(agent, failure, modelId, this._deps, this._logger, this._gateway);
  }
  authRelogins(): readonly AuthReloginNotice[] {
    return this._tracker.notices();
  }
  clear(): void {
    this._tracker.clear();
  }
  refreshAuthCooldowns(): Promise<void> {
    return refreshAuthCooldowns(this._store, this._tracker, this._deps, this._logger, this._gateway);
  }
}
