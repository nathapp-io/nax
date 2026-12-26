/**
 * The native session adapter: openSession / sendTurn / closeSession over
 * nax-ai, no subprocess. openSession/closeSession are transcript-file
 * bookkeeping, and sendTurn maps the native turn loop (session/turn-loop.ts)
 * over streamed model calls (`stream-complete.ts`; the compaction summary uses
 * complete()) — nax owns the conversation because nax-ai's client is
 * stateless (ADR-027 section 10, ADR-028).
 */

import { randomUUID } from "node:crypto";
import { type Client, isGatewayRouted, type ResolvedModel } from "@nathapp/nax-ai";
import type { NativeGatewayOptions } from "#src/config/schemas-gateway";
import { priceCall } from "#src/cost/core/index";
import { getSafeLogger, NaxError } from "#src/infra/index";
import type { CompactResult } from "#src/session/agent-session-types";
import {
  type AgentSessionAdapter,
  type OpenSessionOpts,
  type SendTurnOpts,
  type SessionHandle,
  SessionTurnError,
  type TurnResult,
} from "#src/session/session-types";
import { createTurnDeadline } from "#src/session/turn-deadline";
import { TurnEndAbort } from "#src/session/turn-end-abort";
import { _adapterDeps, authFields, isProtocolStreamError } from "./adapter-deps.ts";
import { _clientDeps, getNativeClient, type NativeCatalogOverrides } from "./client.ts";
import type { GuardedCredentialStore } from "./credentials/index.ts";
import { type CredentialSource, createSessionCredentialStore } from "./credentials/session-source.ts";
import { toAdapterFailure } from "./errors.ts";
import { billedOnFailure } from "./failed-round-trip-spend.ts";
import { gatewayRouting, gatewayTagHeaders, hasGatewayKey } from "./gateway.ts";
import { NATIVE_AGENT, parseNativeModel } from "./models.ts";
import { withRequestAuth } from "./request-auth.ts";
import { createInstructionInteraction } from "./session/instruction-interaction.ts";
import { compactHistory as compactStoredHistory } from "./session/manual-compaction.ts";
import {
  closeNativeSession,
  createNativeSessionState,
  markNativeTurnOutcome,
  type NativeSessionState,
  openNativeSession,
  systemFieldFor,
} from "./session/session.ts";
import { createSessionSummarizer, resolveSessionModel } from "./session/session-summarizer.ts";
import { buildNativeStreamEvent } from "./session/turn-events.ts";
import { runNativeTurn } from "./session/turn-loop.ts";
import { readNativeTurnFailureUsage, type TurnDeps } from "./session/turn-types.ts";
import { streamComplete } from "./stream-complete.ts";

/**
 * Fallback whole-turn budget when a session's timeout entry is missing.
 *
 * Matches `execution.sessionTimeoutSeconds`' own default. The turn MUST stay
 * bounded: an absent entry previously degraded to an unbounded deadline with
 * no per-call timer either, silently removing the guard this module exists to
 * apply. Bounded-and-logged beats unbounded-and-quiet.
 */
const FALLBACK_TURN_TIMEOUT_SECONDS = 3600;

/**
 * The turn budget a session's recorded timeout gives: `undefined` (no deadline) for a
 * session opened with `noTurnDeadline`, which records `null` (#2962); the recorded seconds
 * otherwise, or the fallback when none was recorded.
 */
export function recordedTurnBudgetSeconds(recorded: number | null | undefined): number | undefined {
  if (recorded === null) return undefined;
  return recorded ?? FALLBACK_TURN_TIMEOUT_SECONDS;
}

/**
 * US-003: the per-turn inputs the adapter forwards verbatim into `TurnDeps`:
 * the plugin-contributed loop handlers and the facts their handlers read, plus
 * (S3-3) the turn's `onTurnEvent` sink. Built here rather than inline in
 * `sendTurn` because those conditional spreads are what pushed that method past
 * its recorded cognitive complexity; each field is omitted entirely when the
 * caller supplied none, so a session that loaded no `loop-handlers` plugin and
 * sets no sink carries none of these keys.
 */
function perTurnDeps(opts: SendTurnOpts): Pick<TurnDeps, "loopHandlers" | "loopHandlerContext" | "onTurnEvent"> {
  return {
    ...(opts.loopHandlers !== undefined ? { loopHandlers: opts.loopHandlers } : {}),
    ...(opts.loopHandlerContext !== undefined ? { loopHandlerContext: opts.loopHandlerContext } : {}),
    ...(opts.onTurnEvent !== undefined ? { onTurnEvent: opts.onTurnEvent } : {}),
  };
}

function assertImageInput(handle: SessionHandle, resolved: ResolvedModel, images: SendTurnOpts["images"]): void {
  if (images?.length && resolved.input?.includes("image") !== true) {
    throw new NaxError(
      `Native model "${resolved.provider}/${resolved.id}" does not support image input`,
      "NATIVE_IMAGE_INPUT_UNSUPPORTED",
      { stage: "native-session", sessionName: handle.id, provider: resolved.provider, model: resolved.id },
    );
  }
}

const adapterStates = new WeakMap<NativeSessionAdapter, NativeSessionState>();

/** The adapter's per-session state. `/internal` only: tests and the S3 facade read it; nax never does. */
export function nativeSessionStateOf(adapter: NativeSessionAdapter): NativeSessionState {
  const state = adapterStates.get(adapter);
  if (state === undefined) {
    throw new NaxError("NativeSessionAdapter has no session state", "NATIVE_SESSION_STATE_MISSING", {
      stage: "native-session",
    });
  }
  return state;
}

/** Options for an adapter that owns its client and/or its credentials (S3 5.2). */
export interface NativeSessionAdapterOptions {
  /** A credential source owned by this adapter. Implies an owned client. */
  readonly credentials?: CredentialSource;
  /** Build and own a client even without `credentials` (for per-session catalog overrides). */
  readonly ownClient?: boolean;
  /** Routes the requests of routed providers through a gateway (`agent.native.gateway`). */
  readonly gateway?: NativeGatewayOptions;
}

export class NativeSessionAdapter implements AgentSessionAdapter {
  private readonly ownStore: GuardedCredentialStore | undefined;
  private ownClient: Promise<Client> | undefined;
  private readonly owns: boolean;
  private readonly gateway: NativeGatewayOptions | undefined;

  constructor(
    private readonly catalogOverrides: NativeCatalogOverrides = [],
    options: NativeSessionAdapterOptions = {},
  ) {
    adapterStates.set(this, createNativeSessionState());
    this.ownStore = options.credentials !== undefined ? createSessionCredentialStore(options.credentials) : undefined;
    this.gateway = options.gateway;
    this.owns = this.ownStore !== undefined || options.ownClient === true;
  }

  /** The module memo for nax (one client per process, as before); an owned client for an embedder session. */
  private client(): Promise<Client> {
    if (!this.owns) return getNativeClient(this.catalogOverrides, this.gateway);
    this.ownClient ??= _clientDeps
      .build(this.catalogOverrides, {
        ...(this.ownStore !== undefined ? { credentials: this.ownStore } : {}),
        ...(this.gateway !== undefined ? { gateway: this.gateway } : {}),
      })
      .catch((err: unknown) => {
        this.ownClient = undefined;
        throw err;
      });
    return this.ownClient;
  }

  /** The session's gateway tag header for `provider`, or `{}`. */
  private tagHeaders(
    sessionName: string,
    model: { readonly provider: string; readonly protocol?: string },
  ): { readonly headers?: Readonly<Record<string, string>> } {
    return gatewayTagHeaders(this.gateway, model, this.state.requestTags.get(sessionName));
  }

  private get state(): NativeSessionState {
    return nativeSessionStateOf(this);
  }

  /**
   * Can this agent authenticate to at least one provider?
   *
   * Deliberately not "is the provider this run needs satisfied": this method
   * takes no provider, and it cannot get one. The registry receives the
   * manager's config slice, and agentManagerConfigSelector excludes
   * config.models by design (ADR-019). Probing every provider for a specific
   * answer is not an alternative either — pi's resolve() may execute commands.
   *
   * So this prunes exactly one case: nothing stored anywhere and nothing
   * ambient. That is the real failure — a user who has never run
   * `nax auth login` and has no provider environment variables — and every
   * native call is going to fail anyway. A wrong-provider credential still
   * surfaces per request, through the typed mapping from ProtocolError.kind
   * "auth" to availability / fail-auth.
   *
   * US-004: with `auth.source: "exec"` it answers true without asking anything.
   * A helper's providers cannot be listed, so an empty credential file says
   * nothing about whether this run can authenticate — and spawning the helper
   * here would put a credential read before the run has any reason for one.
   *
   * Errors resolve to true. Pruning an agent that would have worked kills a
   * run; the opposite costs one request-time error that is already handled.
   */
  async hasCredentials(): Promise<boolean> {
    try {
      if (this.ownStore !== undefined) return true;
      if (await _adapterDeps.authSourceIsExec()) return true;
      const gateway = this.gateway;
      if (gateway !== undefined && (await hasGatewayKey(gateway))) return true;
      // With a gateway only providers that are not routed count; the stored `gateway` entry counts for nothing.
      const direct = (id: string): boolean =>
        gateway === undefined || !(id === "gateway" || isGatewayRouted(gateway, id));
      if ((await _adapterDeps.listStoredProviders()).some((entry) => direct(entry.providerId))) return true;
      if (
        this.catalogOverrides.some(
          (o) => o.authEnv !== undefined && direct(o.provider) && !!_adapterDeps.readEnv(o.authEnv),
        )
      ) {
        return true;
      }
      return await (gateway === undefined
        ? _adapterDeps.anyAmbientCredential()
        : _adapterDeps.anyAmbientCredential(direct));
    } catch {
      return true;
    }
  }

  openSession(name: string, opts: OpenSessionOpts): Promise<SessionHandle> {
    return openNativeSession(this.state, name, opts);
  }

  /** Resolve the current handle's model; absent input metadata is text-only. */
  async imageInput(handle: SessionHandle): Promise<boolean> {
    const { provider, model } = parseNativeModel(handle.modelDef?.model ?? "");
    const client = await this.client();
    const resolved = await client.model(provider, model);
    return resolved.input?.includes("image") === true;
  }

  sendTurn(handle: SessionHandle, prompt: string, opts: SendTurnOpts): Promise<TurnResult> {
    return withRequestAuth(() => this.sendTurnRequest(handle, prompt, opts));
  }

  private async sendTurnRequest(handle: SessionHandle, prompt: string, opts: SendTurnOpts): Promise<TurnResult> {
    const client = await this.client();
    // US-002: the model, rate card, window, settings and session id come from
    // the same resolution manual compaction uses, so the two cannot disagree
    // about what this session is.
    const sessionModel = await resolveSessionModel(client, this.state, handle);
    const { rates, pricingSource, contextWindow, thinking, provider, sessionId } = sessionModel;
    const resolved = sessionModel.model;
    const routing = gatewayRouting(this.gateway, resolved);
    // Refuse before runNativeTurn: its error path deliberately saves history.
    assertImageInput(handle, resolved, opts.images);
    this.state.repositoryInstructions
      .get(handle.id)
      ?.setContextBudget(contextWindow, this.state.systemPrompts.get(handle.id));
    // Read BEFORE the turn: an absent setting must stay absent in TurnDeps, so
    // "this session recorded none" and "recorded settings that disable
    // compaction" stay distinguishable for the loop. The fallback the
    // resolution applies is the manual path's keep budget, nothing more.
    const recordedCompaction = this.state.compaction.get(handle.id);
    const storedTimeoutSeconds = this.state.timeouts.get(handle.id);
    if (storedTimeoutSeconds === undefined) {
      getSafeLogger()?.warn("native-adapter", "session has no recorded timeout; falling back to the default budget", {
        sessionName: handle.id,
        fallbackTimeoutSeconds: FALLBACK_TURN_TIMEOUT_SECONDS,
      });
    }
    const budgetSeconds = recordedTurnBudgetSeconds(storedTimeoutSeconds);
    // `timeoutSeconds` labels the turn's events and deadline reason; 0 marks "no deadline".
    const timeoutSeconds = budgetSeconds ?? 0;
    // S3-4: the session's system prompt (facade `instructions`), or `{}`.
    // Resolved here so the `complete` closure spreads it without a branch.
    const instructionInteraction = createInstructionInteraction(
      this.state.repositoryInstructions.get(handle.id),
      opts.interactionHandler,
    );

    // One budget for the whole turn, not one per round-trip. Created here
    // because this is where `timeoutSeconds` is known; consulted by the loop.
    const deadline = createTurnDeadline(budgetSeconds, () => _adapterDeps.now());

    const hooks = this.state.streamHooks.get(handle.id);
    // One callId per turn, mirroring SpawnAcpSession.prompt(). `runId` is
    // backfilled by the runtime's forwarding closure, which is the only place
    // that knows it — see runtime/index.ts.
    const callId = randomUUID();
    // The transcript/ledger join key, not a stream id. `this.state.transcriptOwners`
    // is keyed on this same `handle.id` and already holds the session's
    // `transcriptOwner` (`scopeId ?? callId` from session-run-hop.ts). Omitted
    // entirely when the session declared no owner, so an absent key reads as
    // "unknown" rather than as a wrong one.
    const owner = this.state.transcriptOwners.get(handle.id);
    const eventBase = {
      callId,
      runId: "",
      agentName: handle.agentName,
      sessionName: handle.id,
      ...(owner !== undefined ? { scopeId: owner } : {}),
    };
    const turnController = new AbortController();
    // The watchdog's cancel handle IS the turn controller, so an idle cancel
    // and the whole-turn deadline end the same in-flight call. Registering
    // through the hook (rather than a private registry) is what lets
    // sendPrompt tell a watchdog cancel from an unrelated process kill.
    //
    // US-003: the reason names WHY the turn ended, so an abandoned tool's
    // result can say it (session/session-interaction.ts). It keeps the
    // AbortError contract — `TurnEndAbort` is named "AbortError" — because the
    // session manager and the watchdog classification key on that name.
    hooks?.onActiveCall?.(callId, async () =>
      turnController.abort(new TurnEndAbort("turn cancelled by its active-call cancel (idle watchdog or soft cancel)")),
    );
    hooks?.onStreamActivity?.({
      ...eventBase,
      kind: "agent.call_started",
      model: handle.modelDef?.model ?? "",
      timeoutSeconds,
      timestamp: Date.now(),
    });

    // US-002: one per-turn signal, fanned in from the caller's
    // `opts.signal`, the watchdog's `turnController.signal`, and a
    // whole-turn deadline timer armed with `deadline.remainingMs()`. The
    // timer is cleared at turn settlement (finally, below) so the AbortSignal
    // any(...) does not keep a timer alive past the turn's end. Complete and
    // summarize retain their per-call timers but combine them with this same
    // turnSignal so a turn-cancel reaches an in-flight call mid-roundtrip.
    const deadlineController = new AbortController();
    const deadlineMs = deadline.remainingMs();
    const deadlineTimer =
      deadlineMs !== undefined
        ? _adapterDeps.setTimeout(
            () => deadlineController.abort(new TurnEndAbort(`native turn deadline of ${timeoutSeconds}s reached`)),
            deadlineMs,
          )
        : undefined;
    const turnSignals: AbortSignal[] = [turnController.signal, deadlineController.signal];
    if (opts.signal !== undefined) turnSignals.unshift(opts.signal);
    const turnSignal = AbortSignal.any(turnSignals);
    const turnOpts = { ...opts, interactionHandler: instructionInteraction.handler };

    let result: TurnResult;
    try {
      // US-002: clear the deadline timer at turn settlement, no matter how
      // the turn ends (clean exit, throw, or any other path). The
      // `AbortSignal.any` above holds a reference to `deadlineController.signal`,
      // so a settled turn must drop its timer to avoid keeping it armed past
      // the turn boundary.
      result = await runNativeTurn(handle, prompt, turnOpts, {
        sessionState: this.state,
        deadline,
        contextWindow,
        ...(recordedCompaction !== undefined ? { compaction: sessionModel.compaction } : {}),
        ...(this.state.transportRetry.get(handle.id) !== undefined
          ? { transportRetry: this.state.transportRetry.get(handle.id) }
          : {}),
        ...(this.state.spinBreakers.get(handle.id) !== undefined
          ? { spinBreaker: this.state.spinBreakers.get(handle.id) }
          : {}),
        ...(opts.loopEvents !== undefined ? { loopEvents: opts.loopEvents } : {}),
        // US-003: the run's plugin-contributed loop handlers and the facts
        // their handlers read travel the same way as `loopEvents` — both are
        // per-turn inputs the loop installs onto its registry rather than
        // state the adapter owns.
        ...perTurnDeps(opts),
        // US-002: the one per-turn signal threaded into the batch and the
        // in-flight coding-tool runtime. When `opts.signal` and the watchdog
        // and the deadline are all absent, `turnSignal` is a non-aborted
        // composite that behaves as the no-signal regression guard requires.
        signal: turnSignal,
        // US-002 AC14: forward an onWaiting callback the batch can hand to
        // every coding-tool request. Wired in US-004 to emit the keepalive
        // activity; today it is a no-op so the field plumbing is real in the
        // production native path even though the keepalive is not yet
        // active. The handler copies it onto the tool's `ToolCallContext`
        // and a tool that blocks on a human approval calls it before the wait.
        onWaiting: () => {},
        pricingSource,
        onActivity: (activity) => {
          hooks?.onStreamActivity?.(buildNativeStreamEvent(eventBase, activity, Date.now()));
        },
        summarize: createSessionSummarizer({
          resolution: sessionModel,
          deadline,
          signal: turnSignal,
          ...this.tagHeaders(handle.id, resolved),
        }),
        complete: async (messages, tools, requestOptions, onDelta) => {
          // The controller is armed with what is LEFT of the turn, so N
          // round-trips can no longer add up to N x timeoutSeconds. Still
          // combined with any caller-supplied opts.signal via AbortSignal.any so
          // either can end the call. US-002: also combined with the per-turn
          // turnController + deadlineController signals so an in-flight call
          // observes the same cancellation the batch sees between calls.
          const remainingMs = deadline.remainingMs();
          const controller = new AbortController();
          const timer =
            remainingMs !== undefined ? _adapterDeps.setTimeout(() => controller.abort(), remainingMs) : undefined;
          const signal = AbortSignal.any(
            opts.signal !== undefined
              ? [opts.signal, controller.signal, turnController.signal, deadlineController.signal]
              : [controller.signal, turnController.signal, deadlineController.signal],
          );
          // The loop-event bag speaks in booleans: `false` turns thinking off
          // for this request, while `true` leaves the session's resolved level
          // in place. nax-ai accepts a thinking LEVEL rather than a boolean, so
          // normalize at this boundary. `false` must become "off", not an
          // absent level: absent means the backend default, which on a model
          // that cannot disable thinking is adaptive at effort high (#2686).
          // nax-ai clamps "off" to the lowest level such a model supports, so
          // there `false` still enables thinking, and a `temperature` set
          // alongside it is dropped by the backend as for any thinking request.
          const requestThinking = requestOptions?.thinking === false ? "off" : thinking;

          try {
            instructionInteraction.acknowledge();
            const res = await billedOnFailure(rates, () =>
              streamComplete(
                client,
                resolved,
                {
                  messages,
                  ...(tools.length > 0 ? { tools } : {}),
                  sessionId,
                  ...this.tagHeaders(handle.id, resolved),
                  ...systemFieldFor(this.state, handle.id),
                  signal,
                  ...(requestThinking !== undefined ? { thinking: requestThinking } : {}),
                  ...(requestOptions?.temperature !== undefined ? { temperature: requestOptions.temperature } : {}),
                  // nax#1835: "short" is fixed, not config-driven (this repo's
                  // precedent -- the compaction design -- rejects knobs added
                  // before evidence). The turn loop's round trips are seconds
                  // apart, so "short" already hits; "long" would only pay off for
                  // a later turn and bills more at write time for a window this
                  // turn does not need. Only this round-trip closure sets it: the
                  // one-shot complete() and the summarize closure below have no
                  // successor turn (or, for summarize, a shape unlikely to repeat)
                  // to reuse the entry, so a cache write there costs more than it
                  // saves.
                  cacheRetention: "short",
                },
                onDelta,
              ),
            );
            const usage = res.usage;
            // Single `priceCall` invocation: `costUsd` and `resolvedRates`
            // come from the same call so they cannot diverge — the
            // verifiability property the story names ("recorded rates
            // reproduce recorded cost") would silently break if tier
            // selection ever grew a side channel.
            const { costUsd, resolvedRates } = priceCall(usage, rates);
            return {
              text: res.text,
              ...(res.toolCalls !== undefined ? { toolCalls: res.toolCalls } : {}),
              ...(res.thinking !== undefined ? { thinking: res.thinking } : {}),
              usage,
              costUsd,
              // US-002: thread the per-call resolved rates back to
              // `runNativeTurn` so it can stamp them on the `TurnResult`.
              // The last round-trip's rates win — each round-trip re-prices
              // on its own usage, and the most recent decision is what
              // affected the user's last-mile spend.
              rates: resolvedRates,
            };
          } finally {
            if (timer !== undefined) _adapterDeps.clearTimeout(timer);
            // #2846: release the per-call signal. `AbortSignal.any` keeps a combined signal
            // that has abort listeners alive for as long as a source can still abort, and
            // `opts.signal` outlives the session, so every round trip's signal stayed
            // reachable. The call has settled, so aborting it cancels nothing.
            controller.abort();
          }
        },
      });
    } catch (err) {
      hooks?.onStreamActivity?.({
        ...eventBase,
        kind: "agent.call_ended",
        status: turnController.signal.aborted ? "cancelled" : "error",
        timestamp: Date.now(),
      });
      markNativeTurnOutcome(this.state, handle.id, true);
      // The same treatment complete() gives a protocol fault, on the path that
      // was missing it (nax#1838). Rethrowing untouched left build-hop-callback
      // to synthesise a generic fail-adapter-error, which cost a rate limit its
      // backoff and an auth failure its unavailable mark.
      //
      // nax#1840: classification and cost are read off two different error
      // classes, and a throw can only be one. SessionTurnError is the carrier
      // both hop callbacks already read cost off, so it now also carries the
      // classification (its optional adapterFailure field) — one throw, both
      // facts. runNativeTurn attaches whatever was already spent on earlier
      // round trips to this same err before it reaches here; read it back
      // rather than dropping it as the pre-#1840 SessionFailureError did.
      //
      // Only a protocol fault is wrapped. A TypeError from our own code is not a
      // vendor failure, and dressing it as one would hide the bug.
      if (isProtocolStreamError(err)) {
        const adapterFailure = toAdapterFailure(err.protocolError, routing);
        const usage = readNativeTurnFailureUsage(err);
        throw new SessionTurnError(
          err.protocolError.message,
          false,
          adapterFailure.retriable,
          usage?.tokenUsage,
          usage?.costUsd,
          undefined,
          // pricingSource — the native protocol-fault path has no rate card
          // to name here; left undefined (SessionTurnError.pricingSource).
          undefined,
          adapterFailure,
        );
      }
      throw err;
    } finally {
      if (deadlineTimer !== undefined) _adapterDeps.clearTimeout(deadlineTimer);
    }

    hooks?.onStreamActivity?.({
      ...eventBase,
      kind: "agent.call_ended",
      status: result.timedOut === true ? "timeout" : turnController.signal.aborted ? "cancelled" : "success",
      timestamp: Date.now(),
    });
    markNativeTurnOutcome(this.state, handle.id, false);
    // Routed requests use the identity captured at key resolution, never another turn's last read.
    return { ...result, ...authFields(provider, this.ownStore, routing !== undefined) };
  }

  /**
   * US-002: compact the stored history on demand, for a person who is done with
   * an exploration and starting the next one.
   *
   * The whole budget this call gets is the facade's: its signal aborts on the
   * session's turn deadline or on close, and this method only adds the same
   * per-call ceiling a turn's model calls carry. The transcript is loaded,
   * planned against and saved by `compactHistory` (session/manual-compaction.ts);
   * this method supplies what it cannot reach for itself — the session's client,
   * its state, and a deadline.
   *
   * A missing timeout entry falls back to the turn default WITHOUT a warning,
   * unlike `sendTurn`: a facade session always records one, so a missing entry
   * is not the unbounded degradation the turn's warning names. A session
   * opened with `noTurnDeadline` compacts with no deadline, like its turns.
   */
  async compactHistory(handle: SessionHandle, opts: { signal: AbortSignal }): Promise<CompactResult> {
    const client = await this.client();
    const compactModel = parseNativeModel(handle.modelDef?.model ?? "");
    const compactResolved = await client.model(compactModel.provider, compactModel.model).catch(() => compactModel);
    return compactStoredHistory({
      state: this.state,
      handle,
      client,
      deadline: createTurnDeadline(recordedTurnBudgetSeconds(this.state.timeouts.get(handle.id)), () =>
        _adapterDeps.now(),
      ),
      signal: opts.signal,
      ...this.tagHeaders(handle.id, compactResolved),
    });
  }

  closeSession(handle: SessionHandle): Promise<void> {
    // The adapter interface has no failure signal, so the verdict comes from the
    // session's last turn (markNativeTurnOutcome) rather than from this call.
    // Passing a literal false here is what deleted the transcript of a failed
    // session -- the one the retry reloads and a human reads (nax#1838).
    return closeNativeSession(this.state, handle);
  }

  /**
   * Run teardown addresses a session the process no longer has a handle for,
   * by id string (execution/session-manager-runtime.ts). Without this the
   * native maps were unreachable at teardown: every `keepOpen` session was
   * removed from SessionManager._sessions by closeStory while its nine entries
   * stayed behind for the process lifetime.
   *
   * The ACP contract takes a handle string and closeNativeSession takes a
   * SessionHandle, but this adapter's state is keyed by the session-name string
   * both carry, so clear by name rather than synthesising a handle.
   */
  async closePhysicalSession(
    handle: string,
    _workdir?: string,
    _options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    return closeNativeSession(this.state, {
      id: handle,
      agentName: NATIVE_AGENT,
    });
  }
}
