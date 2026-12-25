/**
 * Named-secret source for masked environment variables (US-002).
 *
 * The sandbox masks a variable by name: the command sees a dummy value, and
 * the runtime's own proxy injects the real one on egress. nax therefore has to
 * fetch the real value from the same exec helper that serves provider
 * credentials, using the same one-line process protocol — only the request
 * builder differs (`secretRequestLine`), and the reply is the existing
 * credential reply shape.
 *
 * This module mirrors `createExecCredentialSource`'s lease caching and its
 * secrecy rule: a value is held per name until its `expiresAt` approaches, a
 * decline or failure is never cached, and a value is never handed to a logger.
 * Unlike a provider credential, a helper problem is not thrown: `read` answers
 * `failed` so the launcher can withhold the variable and run the command.
 */

import { errorMessage } from "#src/infra/errors";
import { credentialsConfig } from "#src/infra/index";
import { LEASE_FRESHNESS_MS } from "./exec-source.ts";
import { type HelperProcessResult, runHelper } from "./helper-process.ts";
import { parseReply } from "./helper-protocol.ts";

/** What one read of a named secret decided. */
export type SecretRead =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "declined" }
  | { readonly kind: "failed"; readonly detail: string };

export interface SecretSource {
  read(name: string): Promise<SecretRead>;
}

export interface ExecSecretSourceOptions {
  /** The helper executable, plus any leading argv. `"get"` is appended per call. */
  readonly command: readonly string[];
  /** Hard deadline for one helper call. Defaults to the config schema's 10s. */
  readonly timeoutMs?: number;
  /** Clock for value expiry. Defaults to `Date.now`; tests inject one instead of waiting. */
  readonly now?: () => number;
}

/** Mirrors AuthConfigSchema's `auth.exec.timeoutMs` default; this module is not config-aware. */
const DEFAULT_HELPER_TIMEOUT_MS = 10_000;

/** One cached value. An absent `expiresAt` means "for the life of the source". */
interface CachedValue {
  readonly value: string;
  readonly expiresAt?: number;
}

/** One interpreted helper result, plus the expiry of the value it carried. */
interface EvaluatedRead {
  read: SecretRead;
  expiresAt?: number;
}

/**
 * Translate what the process boundary saw into a `SecretRead`.
 *
 * Every detail is a fixed phrase or the boundary's own diagnostic — never
 * helper stdout, which is where the secret lives.
 */
function evaluate(result: HelperProcessResult): EvaluatedRead {
  switch (result.kind) {
    case "spawn-failed":
    case "no-answer":
    case "timed-out":
    case "stdout-over-cap":
      return { read: { kind: "failed", detail: result.detail } };
    case "exited": {
      if (result.exitCode !== 0) {
        return { read: { kind: "failed", detail: `exited with code ${result.exitCode}` } };
      }
      const reply = parseReply(result.stdout);
      if (reply.kind === "invalid") return { read: { kind: "failed", detail: reply.detail } };
      if (reply.kind === "decline") return { read: { kind: "declined" } };
      return {
        read: { kind: "value", value: reply.lease.key },
        ...(reply.lease.expiresAt === undefined ? {} : { expiresAt: reply.lease.expiresAt }),
      };
    }
  }
}

export function createExecSecretSource(options: ExecSecretSourceOptions): SecretSource {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  /** Values already read, by name. A decline or failure is never stored. */
  const values = new Map<string, CachedValue>();
  /** The helper call already running per name — single-flight, as exec-source.ts does. */
  const inFlight = new Map<string, Promise<SecretRead>>();

  /** A value at or beyond the freshness horizon is reused; anything nearer asks again. */
  function isFresh(cached: CachedValue, at: number): boolean {
    return cached.expiresAt === undefined || cached.expiresAt - at >= LEASE_FRESHNESS_MS;
  }

  /** Ask the helper once for `name` and cache a value reply. */
  async function fetchValue(name: string): Promise<SecretRead> {
    let evaluated: EvaluatedRead;
    try {
      evaluated = evaluate(await runHelper(options.command, { kind: "secret", name }, timeoutMs));
    } catch (cause) {
      // `runHelper` reports every helper failure as a result; this is an
      // unexpected throw, and `read` still answers rather than rejecting.
      evaluated = { read: { kind: "failed", detail: `could not be read: ${errorMessage(cause)}` } };
    }

    if (evaluated.read.kind === "value") {
      values.set(name, {
        value: evaluated.read.value,
        ...(evaluated.expiresAt === undefined ? {} : { expiresAt: evaluated.expiresAt }),
      });
    }
    return evaluated.read;
  }

  async function read(name: string): Promise<SecretRead> {
    const cached = values.get(name);
    if (cached !== undefined && isFresh(cached, now())) {
      return { kind: "value", value: cached.value };
    }

    // Single-flight: a second read for the same name joins the helper call
    // already running rather than spawning a second one. Two spawns would race
    // to replace the cache, so a slower earlier reply could overwrite a newer
    // lease and two commands could hold different values for one name.
    const running = inFlight.get(name);
    if (running !== undefined) return running;

    // Set before the first await, so no concurrent read can miss it.
    const pending = fetchValue(name);
    inFlight.set(name, pending);
    try {
      return await pending;
    } finally {
      if (inFlight.get(name) === pending) inFlight.delete(name);
    }
  }

  return { read };
}

export type AuthConfigReader = () => Promise<{
  source: "file" | "exec";
  exec?: { command: string[]; timeoutMs: number };
}>;

/**
 * The default reader: the host's parsed auth config. The host's `command` is
 * readonly, so it is copied into the reader's mutable shape.
 */
const defaultAuthReader: AuthConfigReader = async () => {
  const auth = await credentialsConfig().readAuthConfig();
  const exec = auth.exec;
  return {
    source: auth.source,
    ...(exec === undefined ? {} : { exec: { command: [...exec.command], timeoutMs: exec.timeoutMs } }),
  };
};

/** The source a session uses when its host supplies none. */
export async function defaultSecretSource(readAuth?: AuthConfigReader): Promise<SecretSource | undefined> {
  let auth: Awaited<ReturnType<AuthConfigReader>>;
  try {
    auth = await (readAuth ?? defaultAuthReader)();
  } catch {
    // An unreadable or unconfigured auth config means no host-supplied helper.
    return undefined;
  }
  if (auth.source !== "exec" || auth.exec === undefined) return undefined;
  return createExecSecretSource({ command: auth.exec.command, timeoutMs: auth.exec.timeoutMs });
}
