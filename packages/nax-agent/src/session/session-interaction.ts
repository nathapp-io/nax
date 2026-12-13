/**
 * The facade's InteractionHandler (spec 5.1, 4.3, 6.1). Routes each loop
 * request:
 * - question -> the pending-ask table (null on timeout or cancel, which the
 *   loop answers with its no-operator text);
 * - an embedder tool -> its own run, after an approval when it is "always";
 * - a built-in coding tool -> the session's CodingToolRuntime, with the call
 *   id in the current-call slot so a policy ask can name it.
 * A failed tool is reported by throwing: the tool batch turns a handler throw
 * into an isError result whose content is the thrown message.
 */
import { getLogger } from "#src/infra/index";
import { NaxError } from "#src/infra/nax-error";
import { capStrings, redactSecrets } from "#src/internal/redact";
import { askDenyReason } from "#src/tools/ask-request";
import type { CodingTool } from "#src/tools/registry";
import type { CodingToolOutcome, CodingToolRuntime, ToolCallContext } from "#src/tools/runtime";
import { cutToByteCap } from "#src/tools/truncate";
import type { EmbedderTool, EmbedderToolContext, EmbedderToolResult } from "./agent-session-types.ts";
import type { AdapterInteraction, AdapterInteractionResponse, InteractionHandler } from "./interaction-handler.ts";
import type { SessionAskPort } from "./session-backend.ts";
import { TurnEndAbort } from "./turn-end-abort.ts";

/** Byte cap on an embedder approval's default summary. */
export const EMBEDDER_SUMMARY_BYTES = 1024;

/**
 * Ceiling on a tool's declared post-abort grace (US-003). A tool that asks for
 * longer is clamped: the turn is already cancelled, and a long grace would hold
 * `close()` open on the person who pressed Esc.
 */
export const MAX_CANCEL_GRACE_MS = 10_000;

/**
 * Redaction scans at most this many bytes of an embedder tool input; the
 * summary keeps far fewer. Same 16x pattern as `turn-event-emitter.ts`'s
 * `REDACTION_SCAN_BYTES` so the bound is comparable to a tool-call input.
 */
const EMBEDDER_SCAN_BYTES = EMBEDDER_SUMMARY_BYTES * 16;

type CodingToolRequest = Extract<AdapterInteraction, { kind: "coding-tool" }>;

export interface SessionInteractionDeps {
  readonly sessionId: string;
  readonly runtime: CodingToolRuntime;
  readonly embedderTools: ReadonlyMap<string, EmbedderTool>;
  /** Declared coding tools withheld by the runtime's advertisement policy. Never execute these calls. */
  readonly unavailableTools?: ReadonlySet<string>;
  /**
   * The host's explanation for a tool name the session does not know, asked at call time (the answer
   * can change as providers resolve). A returned text becomes the denial the model and user see;
   * undefined leaves the call an unknown tool.
   */
  readonly unavailableToolReason?: (toolName: string) => string | undefined;
  readonly asks: SessionAskPort;
  /** The running turn's signal (a never-aborting one between turns). */
  readonly turnSignal: () => AbortSignal;
  readonly setCurrentCallId: (callId: string | undefined) => void;
  /**
   * US-003: qualified tool name -> the grace that tool may take after the turn
   * aborts. Absent, or a name missing from the map, means the generic
   * abandoned outcome the moment the signal aborts. A declared value is
   * normalised before use: non-finite or `<= 0` is no grace, and anything
   * above `MAX_CANCEL_GRACE_MS` is that ceiling.
   */
  readonly cancelGraceByTool?: ReadonlyMap<string, number>;
  /** The timer seam the grace and the close bound run on. Defaults to the process globals. */
  readonly timers?: {
    readonly setTimeout: (fn: () => void, ms: number) => unknown;
    readonly clearTimeout: (id: unknown) => void;
  };
}

/**
 * US-001: the handler also owns a close. Opening one is what the native
 * backend's `close` returns, so `AgentSession.close()` can wait, within a
 * bound, for the tool work it already admitted instead of resolving while a
 * write is still in flight.
 */
export type SessionInteractionHandler = InteractionHandler & { close(): Promise<void> };

type SessionTimers = NonNullable<SessionInteractionDeps["timers"]>;

/**
 * Process-global timers. The grace arms a handle it must cancel on every
 * settle path, which is the sanctioned reason to use `setTimeout` here rather
 * than `Bun.sleep`: a sleep cannot be cleared, so a tool that answers promptly
 * would still hold the turn for the whole grace.
 */
const PROCESS_TIMERS: SessionTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  // The handle is a number on Bun and a Timeout object on Node; the seam keeps
  // it opaque, so this is the one place that recovers the concrete type.
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
};

/** The reason a request admitted after close is abandoned with, and close's abort reason. */
function sessionClosed(sessionId: string): NaxError {
  return new NaxError(`Session "${sessionId}" is closed`, "AGENT_SESSION_CLOSED", {
    stage: "agent-session",
    sessionId,
  });
}

/**
 * US-001: the calls this handler has admitted, and the close signal joined into
 * every one of them.
 *
 * The abandon race above answers the turn at once, which is what keeps a tool
 * that ignores its signal from hanging it — but it also hides when the tool's
 * own work finishes. So each admitted call's UNDERLYING work promise (the
 * `runtime.callTool` promise, or an embedder tool's run) is held here until it
 * settles, independently of the race, and `close()` waits for the last of them.
 *
 * The wait is bounded by `MAX_CANCEL_GRACE_MS`: the filesystem tools that made
 * a write land after close finish in milliseconds, and a tool still running at
 * the bound is logged and left behind exactly as every abandoned tool is today.
 * Repeated `close()` calls return the same promise.
 */
interface AdmittedWork {
  /** The request's signal together with this book's close signal. */
  join(turn: AbortSignal): AbortSignal;
  /** Hold `work` until it settles, whichever way, and return it unchanged. */
  hold<T>(name: string, work: Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function createAdmittedWork(sessionId: string, timers: SessionTimers): AdmittedWork {
  const controller = new AbortController();
  /** Admission order: id -> the tool name, dropped the moment that work settles. */
  const pending = new Map<number, string>();
  let nextId = 1;
  let closing: Promise<void> | undefined;
  /** Settles the promise `close()` returned, once every held call has settled. */
  let drain: (() => void) | undefined;
  let bound: unknown;

  function finishWait(): void {
    if (drain === undefined) return;
    if (bound !== undefined) timers.clearTimeout(bound);
    bound = undefined;
    const finish = drain;
    drain = undefined;
    finish();
  }

  /** Every held call has settled: nothing left to wait for, whatever the clock says. */
  function drained(): void {
    if (pending.size === 0) finishWait();
  }

  function atBound(): void {
    bound = undefined;
    try {
      const tools = [...new Set(pending.values())];
      getLogger().warn("session", "Session closed with tool calls still running", { sessionId, tools });
    } catch {
      // The logger is an embedder-installed slot and may throw. The bound's job
      // is to finish the wait either way: nothing may escape the timer, because
      // an escaping throw would leave close pending for good.
    } finally {
      finishWait();
    }
  }

  function wait(): Promise<void> {
    // Nothing admitted: nothing to drain, and no timer to arm.
    if (pending.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      drain = resolve;
      bound = timers.setTimeout(atBound, MAX_CANCEL_GRACE_MS);
    });
  }

  return {
    join: (turn) => AbortSignal.any([turn, controller.signal]),
    hold(name, work) {
      const id = nextId++;
      pending.set(id, name);
      // Observed, never rethrown: the race has usually answered already, and a
      // late rejection must not surface as an unhandled one.
      const settled = (): void => {
        pending.delete(id);
        drained();
      };
      void work.then(settled, settled);
      return work;
    },
    close() {
      if (closing === undefined) {
        controller.abort(sessionClosed(sessionId));
        closing = wait();
      }
      return closing;
    },
  };
}

/** What the model sees of an embedder tool. The facade's handler runs it; this run is never reached. */
export function embedderToolDescriptor(tool: EmbedderTool): CodingTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    scope: { pathFields: [] },
    async run() {
      return { content: `"${tool.name}" runs through the agent session, not the coding-tool runtime.`, isError: true };
    },
  };
}

export function defaultSummary(input: unknown): string {
  let json: string;
  try {
    // Cap before redactSecrets walks: a multi-MB tool input must not run
    // every SECRET_VALUE_PATTERNS regex (PEM block up to 64KB per match)
    // over megabytes. The post-serialize cutToByteCap is the display cap;
    // this is the scan cap.
    json = JSON.stringify(redactSecrets(capStrings(input, EMBEDDER_SCAN_BYTES))) ?? "null";
  } catch {
    return "[input not serializable]";
  }
  return cutToByteCap(json, EMBEDDER_SUMMARY_BYTES);
}

function toolError(message: string, tool: string, sandbox?: "sandboxed" | "unsandboxed"): NaxError {
  return new NaxError(message, "AGENT_SESSION_TOOL_ERROR", {
    stage: "agent-session",
    tool,
    ...(sandbox !== undefined ? { sandbox } : {}),
  });
}

function summaryFor(tool: EmbedderTool, input: unknown): string {
  if (tool.describe === undefined) return defaultSummary(input);
  try {
    // Same bound as defaultSummary: cap first, then redact, then display-cut.
    // capStrings preserves the string's type at runtime; the cast is the
    // single point where the generic is recovered for cutToByteCap.
    const described = redactSecrets(capStrings(String(tool.describe(input)), EMBEDDER_SCAN_BYTES)) as string;
    return cutToByteCap(described, EMBEDDER_SUMMARY_BYTES);
  } catch {
    return defaultSummary(input);
  }
}

function runSafely(tool: EmbedderTool, input: unknown, ctx: EmbedderToolContext): Promise<EmbedderToolResult> {
  return Promise.resolve()
    .then(() => tool.run(input, ctx))
    .catch((err: unknown) => {
      const cause = err instanceof Error ? err.message : String(err);
      return { content: `Tool "${tool.name}" failed: ${cause}`, isError: true };
    });
}

/**
 * US-004 (nax#2930): the abandoned result both abandoned paths answer with.
 * The session turn controller aborts its signal with a `NaxError` for a cancel,
 * the turn deadline, a stalled consumer and an iterator close, and
 * `AbortSignal.any` keeps the reason of the source that aborted first — so a
 * `NaxError` reason names WHY the turn ended.
 *
 * US-003: the native adapter's own two turn-end aborts carry a `TurnEndAbort`
 * instead — the same `AbortError` name a bare `abort()` produces, with nax's
 * reason in the message. It has no error code, so it renders the message
 * alone; its identity (not its name) is what distinguishes it from the
 * runtime's `DOMException`.
 *
 * Any other reason (a bare `abort()`, a runtime `DOMException`, a plain
 * error) keeps the text that says only that it ended.
 *
 * Evaluated at abandonment time, never before the race: the reason is only
 * observable once the signal has aborted.
 */
export function abandonedToolMessage(name: string, signal: AbortSignal): string {
  const base = `Tool "${name}" was abandoned: the turn ended`;
  const reason: unknown = signal.reason;
  if (reason instanceof NaxError) return `${base} (${reason.code}: ${reason.message}).`;
  if (reason instanceof TurnEndAbort) return `${base} (${reason.message}).`;
  return `${base}.`;
}

/**
 * Settle with `work`, or with `onAbort()` the moment `signal` aborts. The tool
 * batch awaits interaction handlers with no abort race of its own, so a tool
 * that ignores its signal would otherwise hang the turn (and `close()`, which
 * awaits the turn). The abandoned work's late settlement is ignored.
 */
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal, onAbort: () => T): Promise<T> {
  let listener = (): void => {};
  const aborted = new Promise<T>((resolve) => {
    listener = () => resolve(onAbort());
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}

/**
 * Runs the tool, but answers at once when the turn aborts: the batch awaits
 * this handler with no abort race of its own, so a run that ignores its signal
 * would otherwise hang the turn. See `raceAbort`. The run is held by
 * `admitted` first, so US-001's close can wait for it.
 */
async function invoke(
  tool: EmbedderTool,
  input: unknown,
  ctx: EmbedderToolContext,
  admitted: AdmittedWork,
): Promise<EmbedderToolResult> {
  const abandoned = (): EmbedderToolResult => ({
    content: abandonedToolMessage(tool.name, ctx.signal),
    isError: true,
  });
  if (ctx.signal.aborted) return abandoned();
  return raceAbort(admitted.hold(tool.name, runSafely(tool, input, ctx)), ctx.signal, abandoned);
}

async function runEmbedderTool(
  deps: SessionInteractionDeps,
  tool: EmbedderTool,
  request: CodingToolRequest,
  admitted: AdmittedWork,
): Promise<AdapterInteractionResponse> {
  const toolCallId = request.toolCallId ?? "";
  const signal = admitted.join(request.signal ?? deps.turnSignal());
  const input = request.input ?? {};
  // US-001: a request that arrives after close asks for no approval — the ask
  // would be answered cancelled the moment it was issued, and the person would
  // see a question they cannot usefully answer.
  if (tool.approval === "always" && !signal.aborted) {
    const ask = {
      tool: tool.name,
      summary: summaryFor(tool, input),
      reason: `"${tool.name}" asks before every run`,
      callId: toolCallId,
    };
    const outcome = await deps.asks.requestApproval({ ...ask, signal });
    if (outcome.decision !== "allow") {
      const reason = askDenyReason(outcome.decidedBy);
      return { answer: `Denied: ${reason}`, denied: { reason, breach: false } };
    }
  }
  const result = await invoke(tool, input, { sessionId: deps.sessionId, toolCallId, signal }, admitted);
  if (result.isError === true) throw toolError(result.content, tool.name);
  return { answer: result.content };
}

function toolCallContext(request: CodingToolRequest): ToolCallContext {
  return {
    ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    ...(request.roundTrips !== undefined ? { roundTrips: request.roundTrips } : {}),
    ...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
    ...(request.deferModelTruncation !== undefined ? { deferModelTruncation: request.deferModelTruncation } : {}),
    ...(request.signal !== undefined ? { signal: request.signal } : {}),
    ...(request.onWaiting !== undefined ? { onWaiting: request.onWaiting } : {}),
  };
}

/**
 * A declared grace, normalised: non-finite or non-positive means the tool has
 * none to offer, and anything above `MAX_CANCEL_GRACE_MS` is that ceiling.
 */
function normaliseCancelGrace(declared: number | undefined): number | undefined {
  if (declared === undefined || !Number.isFinite(declared) || declared <= 0) return undefined;
  return Math.min(declared, MAX_CANCEL_GRACE_MS);
}

/**
 * Settle with `work`, or with `onExpire()` once `signal` has been aborted for
 * `graceMs`. That window is a provider tool's chance to answer its own
 * cancellation (US-003) — the outcome it returns still maps exactly as an
 * unaborted call's does. A settlement after the window is observed and
 * ignored, and its rejection handler is attached up front so a late rejection
 * is never unhandled. The timer is cleared on every settle path.
 */
function raceCancelGrace<T>(options: {
  readonly work: Promise<T>;
  readonly signal: AbortSignal;
  readonly graceMs: number;
  readonly timers: SessionTimers;
  readonly onExpire: () => T;
}): Promise<T> {
  const { work, signal, graceMs, timers, onExpire } = options;
  return new Promise<T>((resolve, reject) => {
    let timer: unknown;
    let settled = false;
    const settle = (answer: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", startGrace);
      if (timer !== undefined) timers.clearTimeout(timer);
      answer();
    };
    function startGrace(): void {
      timer = timers.setTimeout(() => settle(() => resolve(onExpire())), graceMs);
    }
    work.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
    if (signal.aborted) startGrace();
    else signal.addEventListener("abort", startGrace, { once: true });
  });
}

/**
 * One coding-tool call, raced against the turn's abort: at once when the tool
 * declares no grace, or within that grace when it does — which is how a
 * provider tool returns its own outcome after the person pressed Esc.
 */
async function callTool(
  deps: SessionInteractionDeps,
  request: CodingToolRequest,
  signal: AbortSignal,
  abandoned: () => CodingToolOutcome,
  admitted: AdmittedWork,
): Promise<CodingToolOutcome> {
  const work = admitted.hold(
    request.name,
    deps.runtime.callTool(request.name, request.input ?? {}, { ...toolCallContext(request), signal }),
  );
  const graceMs = normaliseCancelGrace(deps.cancelGraceByTool?.get(request.name));
  if (graceMs === undefined) return raceAbort(work, signal, abandoned);
  return raceCancelGrace({ work, signal, graceMs, timers: deps.timers ?? PROCESS_TIMERS, onExpire: abandoned });
}

/** Map a tool outcome onto the handler's answer, denial or throw. */
function answerFor(outcome: CodingToolOutcome, name: string): AdapterInteractionResponse {
  if (outcome.kind === "denied") {
    return { answer: `Denied: ${outcome.reason}`, denied: { reason: outcome.reason, breach: outcome.breach } };
  }
  if (outcome.kind === "error") throw toolError(outcome.content, name, outcome.sandbox);
  return {
    answer: outcome.content,
    ...(outcome.sandbox !== undefined ? { sandbox: outcome.sandbox } : {}),
    // US-002: a successful tool's images ride the answer to the loop's
    // `after_tool` chokepoint. An error outcome never has any, and an empty
    // list stays absent the way `sandbox` does.
    ...(outcome.images !== undefined && outcome.images.length > 0 ? { images: outcome.images } : {}),
  };
}

async function runCodingTool(
  deps: SessionInteractionDeps,
  request: CodingToolRequest,
  admitted: AdmittedWork,
): Promise<AdapterInteractionResponse> {
  deps.setCurrentCallId(request.toolCallId);
  try {
    // US-001: the request's turn signal and the handler's close signal, so a
    // call admitted before close is aborted by it (and a call arriving after
    // close is abandoned before it reaches the runtime).
    const signal = admitted.join(request.signal ?? deps.turnSignal());
    const abandoned = (): CodingToolOutcome => ({
      kind: "error",
      content: abandonedToolMessage(request.name, signal),
    });
    // An already-aborted signal never reaches the tool, grace or no grace.
    return answerFor(
      signal.aborted ? abandoned() : await callTool(deps, request, signal, abandoned, admitted),
      request.name,
    );
  } finally {
    deps.setCurrentCallId(undefined);
  }
}

/**
 * US-002: answer a question request. A request carrying `questions` takes the
 * ask port's choice path when the port has one — a host that can draw a card or
 * a form does; `text` already carries the rendered options, so every other
 * consumer (koda, the ACP server, the run-time ACP port, Telegram) keeps
 * today's `askQuestion(text)` and loses nothing.
 */
async function answerQuestion(
  deps: SessionInteractionDeps,
  request: Extract<AdapterInteraction, { kind: "question" }>,
): Promise<AdapterInteractionResponse | null> {
  const askChoices = deps.asks.askChoices?.bind(deps.asks);
  if (request.questions !== undefined && askChoices !== undefined) {
    const result = await askChoices(request.prompt ?? request.text, request.questions);
    return result === null ? null : { answer: result.text };
  }
  const answer = await deps.asks.askQuestion(request.text);
  return answer === null ? null : { answer };
}

export function createSessionInteractionHandler(deps: SessionInteractionDeps): SessionInteractionHandler {
  const admitted = createAdmittedWork(deps.sessionId, deps.timers ?? PROCESS_TIMERS);
  return {
    async onInteraction(request) {
      if (request.kind === "question") return answerQuestion(deps, request);
      if (request.kind === "context-tool") {
        // A model may still call a denied tool it remembers from earlier turns.
        // Keep it hidden, but distinguish a policy refusal from an unknown name.
        if (deps.unavailableTools?.has(request.name)) {
          const reason = `Tool "${request.name}" is not available under the session policy`;
          return { answer: `Denied: ${reason}`, denied: { reason, breach: false } };
        }
        const hostReason = deps.unavailableToolReason?.(request.name);
        if (hostReason !== undefined)
          return { answer: `Denied: ${hostReason}`, denied: { reason: hostReason, breach: false } };
        throw toolError(`Unknown tool "${request.name}"`, request.name);
      }
      const tool = deps.embedderTools.get(request.name);
      return tool !== undefined
        ? runEmbedderTool(deps, tool, request, admitted)
        : runCodingTool(deps, request, admitted);
    },
    close: () => admitted.close(),
  };
}
