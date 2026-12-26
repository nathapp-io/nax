/**
 * Obtaining and managing credentials, in nax's vocabulary.
 *
 * This file and its siblings are the only place in src/ permitted to import
 * nax-ai (packages/repo-tooling/scripts/check-nax-ai-imports.ts). Nothing it exports carries a
 * nax-ai type, so src/cli/auth.ts can consume it without breaching that gate.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ambientAuthAvailable,
  defaultProviders,
  isGatewayRouted,
  isOAuthFlowPermitted,
  type LoginEvent,
  type LoginInteraction,
  type LoginPrompt,
  login,
  type ProviderId,
} from "@nathapp/nax-ai";
import type { NativeGatewayOptions } from "#src/config/schemas-gateway";
import { NaxError } from "#src/infra/index";
import type { AuthEvent, AuthInteraction, AuthMethod, AuthPrompt, AuthResult } from "./auth-types.ts";
import { naxCredentialStore, readStoredEntries, type StoredEntry } from "./credentials/index.ts";
import { hasGatewayKey } from "./gateway.ts";

/**
 * Deliberately dumb: the two vocabularies are one-for-one by design, so this
 * is a rename boundary rather than a translation with opinions. Both sides use
 * kebab-case, so the names pass straight through.
 */
export function toLoginInteraction(interaction: AuthInteraction): LoginInteraction {
  return {
    prompt: async (prompt: LoginPrompt) => interaction.prompt(prompt as AuthPrompt),
    notify: (event: LoginEvent) => interaction.notify(event as AuthEvent),
  };
}

/**
 * Cancellation is not a failure, and the CLI needs to tell them apart to exit
 * 130 silently. A marker class rather than a code match: an exit status should
 * not depend on message text.
 */
export class AuthCancelledError extends Error {
  constructor(readonly providerId: string) {
    super(`Login for "${providerId}" was cancelled`);
    this.name = "AuthCancelledError";
  }
}

/** Test seam, following the _clientDeps precedent. */
export const _authDeps = {
  login,
  ambientAuthAvailable,
  providerIds: async (): Promise<string[]> => (await defaultProviders()).map((provider) => provider.id),
  /**
   * Injectable timer pair — lets tests drive ambient credential probes'
   * expiry branches off a virtual clock instead of waiting the full 2s
   * production timeout. Mirrors `_heartbeatDeps` / `_idleWatchdogDeps`.
   *
   * @internal
   */
  setTimeout: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as (fn: () => void, ms: number) => unknown,
  clearTimeout: ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>)) as (id: unknown) => void,
};

/**
 * nax-ai's errors are mapped here rather than in the CLI, so its type names
 * stay behind this directory's boundary.
 *
 * A prohibited flow keeps its message: the recorded reason is the whole point
 * of the policy file, and a generic failure would discard it.
 */
function toNaxError(error: unknown, providerId: string): Error {
  if (error instanceof Error) {
    // Nax's own prompts reject with PromptCancelledError from inside the
    // interaction callback, so it surfaces here rather than being converted
    // by nax-ai's login() — that conversion only fires on an aborted signal,
    // and runLogin never threads one.
    if (error.name === "LoginCancelledError" || error.name === "PromptCancelledError") {
      return new AuthCancelledError(providerId);
    }
    if (error.name === "OAuthFlowProhibitedError") {
      return new NaxError(error.message, "AUTH_OAUTH_PROHIBITED", { providerId });
    }
    if (error.name === "AuthMethodUnavailableError") {
      // "requested" separates "this provider offers nothing we can run" from
      // "it offers something, just not the --method you asked for". Collapsing
      // them tells a user whose provider supports oauth that nothing is
      // available, and sends them to a config problem that does not exist.
      const requested = (error as { requested?: string }).requested;
      return new NaxError(
        requested === undefined
          ? `No login method is available for "${providerId}".`
          : `"${providerId}" does not offer "${requested}" login. Omit --method to see what it does offer.`,
        "AUTH_METHOD_UNAVAILABLE",
        { providerId, ...(requested !== undefined ? { requested } : {}) },
      );
    }
    return new NaxError(`Login for "${providerId}" failed: ${error.message}`, "AUTH_LOGIN_FAILED", { providerId });
  }
  return new NaxError(`Login for "${providerId}" failed.`, "AUTH_LOGIN_FAILED", { providerId });
}

/**
 * Obtain a credential and write it to the store.
 *
 * `method` is forwarded, not interpreted: nax-ai owns the table of what each
 * provider offers and rejects an unavailable choice itself. Omitted, it runs
 * its own selection prompt. Deciding here is how the two drift apart.
 *
 * The result is reported exactly as returned. kind is never derived from
 * method — M5's design predicted openrouter would report kind "api-key" and
 * its live run reported "oauth".
 */
export async function runLogin(
  providerId: string,
  interaction: AuthInteraction,
  method?: AuthMethod,
): Promise<AuthResult> {
  try {
    const result = await _authDeps.login({
      providerId,
      credentials: naxCredentialStore(),
      interaction: toLoginInteraction(interaction),
      ...(method !== undefined ? { method } : {}),
    });
    return { providerId: result.providerId, method: result.method, kind: result.kind };
  } catch (error) {
    throw toNaxError(error, providerId);
  }
}

export const DEFAULT_PI_AUTH_PATH = join(homedir(), ".pi", "agent", "auth.json");

export interface ImportOutcome {
  providerId: string;
  status: "imported" | "skipped" | "unsupported" | "refused";
}

type PiEntry = { type?: string; key?: string; access?: string; refresh?: string; expires?: number };

/**
 * pi's on-disk shape is flat and snake-cased; the store's is versioned and
 * kebab-cased. accountId is deliberately dropped: pi derives it from the
 * access-token JWT at request time rather than trusting what is stored, and
 * nax-ai's own credential round-trip already drops it.
 */
function fromPiEntry(
  entry: PiEntry,
): { kind: "api-key"; key: string } | { kind: "oauth"; access: string; refresh: string; expires: number } | undefined {
  if (entry.type === "api_key" && typeof entry.key === "string") {
    return { kind: "api-key", key: entry.key };
  }
  if (
    entry.type === "oauth" &&
    typeof entry.access === "string" &&
    typeof entry.refresh === "string" &&
    typeof entry.expires === "number"
  ) {
    return { kind: "oauth", access: entry.access, refresh: entry.refresh, expires: entry.expires };
  }
  return undefined;
}

/**
 * Bring pi's credentials across.
 *
 * Existing entries are skipped rather than overwritten: import plausibly runs
 * after a fresh login, and silently replacing a credential just obtained would
 * be the worst kind of quiet data loss.
 *
 * The presence check happens inside modify()'s callback, not before it: that
 * is what holds the store's cross-process lock across the whole
 * read-modify-write. Deciding "already present" from a separate, unlocked
 * read would race a concurrent login completing between the two calls.
 */
export async function importPiCredentials(options?: { from?: string; force?: boolean }): Promise<ImportOutcome[]> {
  const path = options?.from ?? DEFAULT_PI_AUTH_PATH;

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new NaxError(`No credential file to import at ${path}.`, "AUTH_IMPORT_SOURCE_MISSING", {
        path,
        cause: error,
      });
    }
    throw new NaxError(`The file at ${path} could not be read.`, "AUTH_IMPORT_SOURCE_UNREADABLE", {
      path,
      cause: error,
    });
  }

  let parsed: Record<string, PiEntry>;
  try {
    parsed = JSON.parse(raw) as Record<string, PiEntry>;
  } catch (error) {
    throw new NaxError(`The file at ${path} is not valid JSON.`, "AUTH_IMPORT_SOURCE_UNREADABLE", {
      path,
      cause: error,
    });
  }

  // JSON.parse accepts `null`, arrays and scalars; none of them is a provider map.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NaxError(`The file at ${path} is not a provider credential map.`, "AUTH_IMPORT_SOURCE_UNREADABLE", {
      path,
    });
  }

  const store = naxCredentialStore();
  const outcomes: ImportOutcome[] = [];

  for (const providerId of Object.keys(parsed).sort()) {
    const entry = parsed[providerId];
    const credential = typeof entry === "object" && entry !== null ? fromPiEntry(entry) : undefined;
    if (credential === undefined) {
      outcomes.push({ providerId, status: "unsupported" });
      continue;
    }
    if (credential.kind === "oauth" && !isOAuthFlowPermitted(providerId as ProviderId)) {
      outcomes.push({ providerId, status: "refused" });
      continue;
    }
    let status: "imported" | "skipped" = "imported";
    await store.modify(providerId, async (existing) => {
      if (existing !== undefined && options?.force !== true) {
        status = "skipped";
        return existing;
      }
      return credential;
    });
    outcomes.push({ providerId, status });
  }

  return outcomes;
}

export async function listStoredProviders(): Promise<StoredEntry[]> {
  return readStoredEntries();
}

/** The providers `runLogin` can log in to: nax-ai's default catalog (S5-4 M-33). */
export async function loginProviderIds(): Promise<string[]> {
  return _authDeps.providerIds();
}

/**
 * Removal, not revocation. pi has no revocation anywhere — its own types
 * define logout as deletion — so the provider-side token stays live until it
 * expires. Callers must not describe this as logging out.
 */
export async function removeStoredProvider(providerId: string): Promise<void> {
  await naxCredentialStore().delete(providerId);
}

export function authImportOutcomeLabel(status: ImportOutcome["status"]): string {
  if (status === "imported") return "imported";
  if (status === "skipped") return "skipped, already present";
  if (status === "refused") return "refused, OAuth login is not permitted for this provider";
  return "unsupported credential type";
}

/**
 * Of these providers, which would ambient auth satisfy on its own?
 *
 * A stored credential owns its provider in pi's resolution order, so any
 * provider named here has a working environment variable that the stored
 * credential is shadowing. This only ever decorates a diagnostic, so a failing
 * probe reports nothing rather than breaking the command around it.
 */
export async function ambientShadows(providerIds: readonly string[]): Promise<string[]> {
  const checked = await Promise.all(
    providerIds.map(async (providerId) => {
      try {
        return (await _authDeps.ambientAuthAvailable(providerId)) ? providerId : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return checked.filter((id): id is string => id !== undefined);
}

/**
 * Of these providers, which have NO credential at all — neither stored nor
 * ambient?
 *
 * Asked for the providers the default native tier map names, so an install
 * whose only credential belongs to another provider fails before a billed call
 * rather than at the first request.
 *
 * What counts as "has a credential": a credential the assembled store serves
 * for that provider, or nax-ai's ambient probe answering true. That probe
 * swallows its own check/resolve errors and answers false, so a provider whose
 * resolution fails IS reported missing — the caller must exclude providers it
 * knows authenticate some other way (catalog overrides). The two cases here
 * that do not guess "no" are the ones this function can see: an unreadable
 * store, and a sweep that outlives AMBIENT_PROBE_TIMEOUT_MS (pi's resolve()
 * "may execute commands") — both report nothing missing.
 *
 * US-004: "has a stored credential" is a read through `naxCredentialStore()`,
 * per provider, rather than a listing of the file. With an exec helper
 * configured only the store knows which source serves a provider, and a helper
 * failure (CREDENTIAL_HELPER_FAILED, CREDENTIAL_HELPER_INVALID) or a refused
 * change (CREDENTIAL_CHANGED) is a run-level fault, not a missing credential —
 * it propagates and refuses the run. The reads also record each provider's
 * baseline (`credential.resolved`) before any story starts, which is what the
 * guard later compares against. They happen before, and outside, the ambient
 * sweep's race below, so a helper slower than the sweep's timeout is still
 * asked — and they are issued as one batch, so N helper-served providers cost
 * the slowest helper rather than the sum of all of them.
 */
export async function providersWithoutCredentials(
  providerIds: readonly string[],
  gateway?: NativeGatewayOptions,
): Promise<string[]> {
  const allUnique = [...new Set(providerIds)];
  const routed = allUnique.filter((id) => isGatewayRouted(gateway, id));
  const unique = allUnique.filter((id) => !routed.includes(id));
  // A routed provider is missing exactly when no gateway key is available; its own entry and variable are never read.
  const routedMissing = gateway !== undefined && routed.length > 0 && !(await hasGatewayKey(gateway)) ? routed : [];
  if (routedMissing.length > 0 && unique.length === 0) return routedMissing;
  const direct = await directProvidersWithoutCredentials(unique);
  return [...routedMissing, ...direct];
}

async function directProvidersWithoutCredentials(unique: readonly string[]): Promise<string[]> {
  const store = naxCredentialStore();
  const stored = new Set<string>();
  // `allSettled`, not `all`: a rejection here is fatal for the run, and `all`
  // would return the moment the first one failed while every sibling read kept
  // going — leaving up to N-1 helper subprocesses alive for their own full
  // timeout, still writing `credential.resolved` entries and guard baselines for
  // a caller that has already thrown. Settling first costs nothing on the happy
  // path (it is one batch either way) and makes the failure path clean.
  // (These reads sit outside the ambient race below on purpose — a helper slower
  // than AMBIENT_PROBE_TIMEOUT_MS is still asked.)
  const served = await Promise.allSettled(
    unique.map(async (providerId) => ({ providerId, credential: await store.read(providerId) })),
  );
  for (const outcome of served) {
    if (outcome.status === "rejected") {
      // A damaged credential file stays "unknown", which is the behaviour this
      // check has always had: reporting the provider missing would look exactly
      // like "you have no credentials" for a file that is merely unreadable.
      if (outcome.reason instanceof NaxError && outcome.reason.code === "CREDENTIAL_FILE_UNREADABLE") return [];
      throw outcome.reason;
    }
    if (outcome.value.credential !== undefined) stored.add(outcome.value.providerId);
  }

  const sweep = Promise.all(
    unique
      .filter((providerId) => !stored.has(providerId))
      .map(async (providerId) => {
        try {
          return (await _authDeps.ambientAuthAvailable(providerId)) ? undefined : providerId;
        } catch {
          return undefined;
        }
      }),
  ).then((missing) => missing.filter((id): id is string => id !== undefined));

  let timer: unknown;
  const expiry = new Promise<string[]>((resolve) => {
    timer = _authDeps.setTimeout(() => resolve([]), AMBIENT_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([sweep, expiry]);
  } finally {
    if (timer !== undefined) _authDeps.clearTimeout(timer);
  }
}

/**
 * How long the whole ambient sweep may take before it gives up and reports
 * "credentialed".
 *
 * Measured today the sweep is ~17ms: the catalog is memoised upstream after a
 * ~15ms first load, and 39 ambient probes take ~2ms because no bundled pi
 * provider defines check() and every resolve() reads environment variables and
 * credential files only. That is a snapshot, not a guarantee — pi's own
 * contract warns resolve() "may execute commands", and sweeping the catalog
 * amplifies that across every provider.
 */
const AMBIENT_PROBE_TIMEOUT_MS = 2_000;

/**
 * Is ANY provider satisfied by ambient auth alone?
 *
 * Deliberately not "is provider X satisfied": the caller
 * (NativeAgentAdapter.hasCredentials) has no provider to ask about, because
 * the model — and so the provider — is chosen per request.
 *
 * Expiry resolves TRUE, not false. Pruning an agent that would have worked
 * kills a run; reporting one that cannot authenticate costs a single
 * request-time auth error that is already mapped and handled. Where this
 * cannot answer, it must not guess "no".
 */
export async function anyAmbientCredential(include?: (providerId: string) => boolean): Promise<boolean> {
  let timer: unknown;

  const sweep = (async (): Promise<boolean> => {
    const ids = (await _authDeps.providerIds()).filter((id) => include === undefined || include(id));
    if (ids.length === 0) return false;

    // Resolve on the first success rather than awaiting every probe, so one
    // satisfied provider does not wait behind a slow one.
    return new Promise<boolean>((resolve) => {
      let outstanding = ids.length;
      const settleOne = (satisfied: boolean): void => {
        if (satisfied) resolve(true);
        else if (--outstanding === 0) resolve(false);
      };
      for (const id of ids) {
        _authDeps.ambientAuthAvailable(id).then(
          (ok) => settleOne(ok),
          // A probe that throws is not a satisfied provider. It is also not a
          // reason to fail the sweep: the other providers still count.
          () => settleOne(false),
        );
      }
    });
  })();

  const expiry = new Promise<boolean>((resolve) => {
    timer = _authDeps.setTimeout(() => resolve(true), AMBIENT_PROBE_TIMEOUT_MS);
  });

  try {
    return await Promise.race([sweep, expiry]);
  } finally {
    if (timer !== undefined) _authDeps.clearTimeout(timer);
  }
}
