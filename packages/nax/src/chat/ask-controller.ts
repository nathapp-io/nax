import {
  type AnswerReply,
  approvalMemoryApplies,
  approvalMemoryKey,
  type ChoiceAnswer,
  type SessionEvent,
} from "@nathapp/nax-agent";
import type { WebGuardRow, WebTrustGrant } from "@nathapp/nax-agent/internal";
import type { ChatMode } from "./chat-mode";

/**
 * The answer a person can give an ask. The two `allow_web_*` choices are what an exposed
 * session's card offers beside allow/deny (US-005): each applies a web trust grant to the
 * session before the ask is answered, and neither is remembered as an approval.
 */
export type AskChoice = "allow_once" | "allow_session" | "deny" | "allow_web_escape" | "allow_web_until_read";
export type ChatApproval = Extract<SessionEvent, { type: "approval_requested" }>;
export type ChatPendingAsk = Extract<SessionEvent, { type: "approval_requested" | "question" }> | HostChoiceAsk;

export interface HostChoiceCard {
  readonly tool: string;
  readonly summary: string;
  readonly reason: string;
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly fallback: string;
  readonly signal?: AbortSignal;
}

export interface HostChoiceAsk extends Omit<HostChoiceCard, "signal"> {
  readonly type: "host_choice";
  readonly requestId: string;
  readonly at: string;
  readonly expiresAt: string;
}

export interface HostApprovalCard {
  readonly tool: string;
  readonly summary: string;
  readonly command?: string;
  readonly reason: string;
  /**
   * Set when the action must have a real answer even in full mode, which otherwise skips the
   * card. A chain carrying a handoff sets it: the handoff pushes a branch and uploads a run
   * record, and koda's own approval of anything billed cannot undo either.
   */
  readonly requiresHostApproval?: true;
  readonly signal?: AbortSignal;
}

export const DEFAULT_HOST_APPROVAL_TIMEOUT_MS = 600_000;
/**
 * The reply a session question is answered with when the user declines it: the question is
 * settled rather than left waiting, and the turn is told plainly that it went unanswered.
 */
export const QUESTION_DECLINED_REPLY = "The user closed the question without answering.";
export const _askControllerDeps = {
  // Cancellable: the handle is cleared whenever the host ask resolves.
  setTimeout: (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> | number =>
    globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle: ReturnType<typeof setTimeout> | number): void => globalThis.clearTimeout(handle),
};
let nextHostRequestId = 0;

interface HostRequest {
  readonly settle: (decision: "allow" | "deny") => void;
  readonly cleanup: () => void;
}

export interface ChatAskControllerOptions {
  readonly mode: ChatMode;
  readonly approvalTimeoutMs?: number;
  readonly now?: () => Date;
  /** The host supplies a closure targeting its current session, not a bound old session. */
  readonly answer: (requestId: string, reply: AnswerReply) => void;
  /** A string rejects an answerable approval before it becomes a card, in every mode; the answer is a plain deny. */
  readonly refuse?: (event: ChatApproval) => string | undefined;
  /**
   * Apply a person's web trust grant to the very session the ask came from (US-005), before
   * the ask is answered. `throughReadCount` is the read count the card drew for an
   * `until-next-read` grant, never a fresh read of the exposure. Absent on a host with no web:
   * the grant choice then answers the ask and creates no trust.
   */
  readonly trustWeb?: (grant: WebTrustGrant, throughReadCount?: number) => void;
}

export interface ChatAskController {
  handle(event: SessionEvent): void;
  requestHostApproval(card: HostApprovalCard): Promise<"allow" | "deny">;
  requestHostChoice(card: HostChoiceCard): Promise<string>;
  requestHostQuestion(card: { text: string; signal?: AbortSignal }): Promise<string | null>;
  resolveChoice(requestId: string, id: string): void;
  pending(): readonly ChatPendingAsk[];
  /**
   * Answer an open ask. A web-exposure approval whose row admits `choice` first applies that
   * grant through `trustWeb` (US-005), so the session the person is looking at is trusted
   * before the tool runs; every other choice answers exactly as `allow_once` or `deny` does.
   */
  resolve(requestId: string, choice: AskChoice, throughReadCount?: number): void;
  canRemember(event: ChatApproval): boolean;
  answerQuestion(requestId: string, text: string): void;
  /**
   * Answers a session question with structured choice answers (US-005): `text` is the same
   * answer rendered for the assessor, and `answers` is what it reads structurally.
   */
  answerChoices(requestId: string, answers: readonly ChoiceAnswer[], text: string): void;
  /** Settles an open question without an answer: a host question with null, a session one with the reply. */
  declineQuestion(requestId: string): void;
  setMode(mode: ChatMode): void;
  reset(): void;
  onChange(listener: () => void): () => void;
}

/** The two choices that apply a web trust grant before their ask is answered (US-005). */
const WEB_ESCAPE: AskChoice = "allow_web_escape";
const WEB_UNTIL_READ: AskChoice = "allow_web_until_read";

/**
 * The rows a sandbox-escape grant answers: the three that leave the sandbox. `git-push` and
 * `unseen-url` are deliberately absent — neither is the sandbox's business, so an escape
 * grant must not silence them.
 */
const ESCAPE_ROWS: ReadonlySet<WebGuardRow> = new Set<WebGuardRow>(["full-network", "unsandboxed", "sandbox-off"]);

/** The one row no grant covers: a read cannot vouch for a URL the session was never shown. */
const UNSEEN_URL: WebGuardRow = "unseen-url";

/**
 * The grant a web-exposure ask admits for `choice`, or undefined when it admits none.
 *
 * Admission needs both halves: the ask must be a web-exposure ask AND carry the row that
 * speaks to the choice. The escape choice is admitted by the three escape rows, the
 * until-read choice by every row but an unseen URL. Anything else — no web exposure, no row
 * (a host ask, a fail-closed ask), or a row that does not speak to the choice — answers allow
 * with no grant, exactly as `allow_once` does: trust is never created by a choice nobody
 * offered.
 */
function webGrantOf(event: ChatApproval, choice: AskChoice): WebTrustGrant | undefined {
  const row = event.webExposureRow;
  if (event.webExposure !== true || row === undefined) return undefined;
  if (choice === WEB_ESCAPE) return ESCAPE_ROWS.has(row) ? "sandbox-escape" : undefined;
  if (choice === WEB_UNTIL_READ) return row === UNSEEN_URL ? undefined : "until-next-read";
  return undefined;
}

class AskController implements ChatAskController {
  private mode: ChatMode;
  private readonly open = new Map<string, ChatPendingAsk>();
  private readonly hosts = new Map<string, HostRequest>();
  private readonly choices = new Map<
    string,
    {
      readonly settle: (id: string) => void;
      readonly cleanup: () => void;
      readonly fallback: string;
    }
  >();
  private readonly questions = new Map<
    string,
    {
      readonly settle: (text: string | null) => void;
      readonly cleanup: () => void;
    }
  >();
  private readonly memory = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: ChatAskControllerOptions) {
    this.mode = options.mode;
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private remove(requestId: string): void {
    if (this.open.delete(requestId)) this.changed();
  }

  requestHostApproval(card: HostApprovalCard): Promise<"allow" | "deny"> {
    if (card.signal?.aborted) return Promise.resolve("deny");
    const requestId = `host-${++nextHostRequestId}`;
    const now = this.options.now?.() ?? new Date();
    const timeout = this.options.approvalTimeoutMs ?? DEFAULT_HOST_APPROVAL_TIMEOUT_MS;
    const waiting = Promise.withResolvers<"allow" | "deny">();
    const abort = () => this.resolve(requestId, "deny");
    const timer = _askControllerDeps.setTimeout(abort, timeout);
    this.hosts.set(requestId, {
      settle: waiting.resolve,
      cleanup: () => {
        _askControllerDeps.clearTimeout(timer);
        card.signal?.removeEventListener("abort", abort);
      },
    });
    this.open.set(requestId, {
      type: "approval_requested",
      requestId,
      sessionId: "host",
      turnId: "host",
      metadata: {},
      at: now.toISOString(),
      expiresAt: new Date(now.getTime() + timeout).toISOString(),
      tool: card.tool,
      summary: card.summary,
      command: card.command,
      reason: card.reason,
    });
    card.signal?.addEventListener("abort", abort, { once: true });
    this.changed();
    return waiting.promise;
  }

  requestHostChoice(card: HostChoiceCard): Promise<string> {
    if (card.signal?.aborted) return Promise.resolve(card.fallback);
    const requestId = `host-choice-${++nextHostRequestId}`;
    const now = this.options.now?.() ?? new Date();
    const timeout = this.options.approvalTimeoutMs ?? DEFAULT_HOST_APPROVAL_TIMEOUT_MS;
    const waiting = Promise.withResolvers<string>();
    const abort = () => this.resolveChoice(requestId, card.fallback);
    const timer = _askControllerDeps.setTimeout(abort, timeout);
    this.choices.set(requestId, {
      settle: waiting.resolve,
      fallback: card.fallback,
      cleanup: () => {
        _askControllerDeps.clearTimeout(timer);
        card.signal?.removeEventListener("abort", abort);
      },
    });
    this.open.set(requestId, {
      type: "host_choice",
      requestId,
      tool: card.tool,
      summary: card.summary,
      reason: card.reason,
      choices: card.choices,
      fallback: card.fallback,
      at: now.toISOString(),
      expiresAt: new Date(now.getTime() + timeout).toISOString(),
    });
    card.signal?.addEventListener("abort", abort, { once: true });
    this.changed();
    return waiting.promise;
  }

  requestHostQuestion(card: { text: string; signal?: AbortSignal }): Promise<string | null> {
    if (card.signal?.aborted) return Promise.resolve(null);
    const requestId = `host-question-${++nextHostRequestId}`;
    const now = this.options.now?.() ?? new Date();
    const timeout = this.options.approvalTimeoutMs ?? DEFAULT_HOST_APPROVAL_TIMEOUT_MS;
    const waiting = Promise.withResolvers<string | null>();
    const abort = () => this.settleHostQuestion(requestId, null);
    const timer = _askControllerDeps.setTimeout(abort, timeout);
    this.questions.set(requestId, {
      settle: waiting.resolve,
      cleanup: () => {
        _askControllerDeps.clearTimeout(timer);
        card.signal?.removeEventListener("abort", abort);
      },
    });
    this.open.set(requestId, {
      type: "question",
      requestId,
      sessionId: "host",
      turnId: "host",
      metadata: {},
      text: card.text,
      at: now.toISOString(),
      expiresAt: new Date(now.getTime() + timeout).toISOString(),
    });
    card.signal?.addEventListener("abort", abort, { once: true });
    this.changed();
    return waiting.promise;
  }

  private settleHostQuestion(requestId: string, text: string | null): void {
    const request = this.questions.get(requestId);
    if (!request) return;
    this.questions.delete(requestId);
    request.cleanup();
    request.settle(text);
    this.remove(requestId);
  }

  resolveChoice(requestId: string, id: string): void {
    const request = this.choices.get(requestId);
    const event = this.open.get(requestId);
    if (!request || event?.type !== "host_choice") return;
    if (id !== request.fallback && !event.choices.some((choice) => choice.id === id)) return;
    this.choices.delete(requestId);
    request.cleanup();
    request.settle(id);
    this.remove(requestId);
  }

  handle(event: SessionEvent): void {
    // Host-owned ids are never answered or externally resolved by the session transport.
    if ("requestId" in event && event.requestId.startsWith("host-")) return;
    if (event.type === "approval_resolved") {
      this.remove(event.requestId);
      return;
    }
    if (event.type !== "approval_requested" && event.type !== "question") return;
    if (event.answerable === false) return;
    if (event.type === "approval_requested") {
      if (this.options.refuse?.(event) !== undefined) {
        this.options.answer(event.requestId, { decision: "deny" });
        return;
      }
      const key = approvalMemoryKey(event);
      const remembered = !event.webExposure && !event.unsandboxed && key !== undefined && this.memory.has(key);
      if (!event.webExposure && (this.mode === "full" || (remembered && approvalMemoryApplies(event, "allow")))) {
        this.options.answer(event.requestId, { decision: "allow" });
        return;
      }
    }
    if (this.open.get(event.requestId) === event) return;
    this.open.set(event.requestId, event);
    this.changed();
  }

  pending(): readonly ChatPendingAsk[] {
    return [...this.open.values()];
  }

  canRemember(event: ChatApproval): boolean {
    return (
      !event.requestId.startsWith("host-") &&
      !event.unsandboxed &&
      !event.webExposure &&
      event.tool !== "Delete" &&
      approvalMemoryKey(event) !== undefined
    );
  }

  resolve(requestId: string, choice: AskChoice, throughReadCount?: number): void {
    const host = this.hosts.get(requestId);
    if (host) {
      this.hosts.delete(requestId);
      host.cleanup();
      host.settle(choice === "deny" ? "deny" : "allow");
      this.remove(requestId);
      return;
    }
    const event = this.open.get(requestId);
    if (event?.type !== "approval_requested") return;
    const key = approvalMemoryKey(event);
    if (choice === "allow_session" && this.canRemember(event) && key !== undefined) this.memory.add(key);
    // The grant lands first: the tool this ask is holding runs the moment `answer` is taken, so a
    // grant applied after it would be recorded against a command that already escaped (US-005).
    const grant = webGrantOf(event, choice);
    if (grant !== undefined) this.options.trustWeb?.(grant, throughReadCount);
    this.options.answer(requestId, { decision: choice === "deny" ? "deny" : "allow" });
    this.remove(requestId);
  }

  answerQuestion(requestId: string, text: string): void {
    if (this.open.get(requestId)?.type !== "question") return;
    if (this.questions.has(requestId)) {
      this.settleHostQuestion(requestId, text);
      return;
    }
    this.options.answer(requestId, { text });
    this.remove(requestId);
  }

  /**
   * Answers a session question with the structured answers behind its text (US-005). The
   * answer is dispatched before the ask is removed, so a session that refuses it — an invalid
   * answer list, an id it never issued — throws with the ask still pending and the card still
   * open. A host question settles through its own promise and takes no answers; an unknown id
   * is nothing at all.
   */
  answerChoices(requestId: string, answers: readonly ChoiceAnswer[], text: string): void {
    if (this.open.get(requestId)?.type !== "question") return;
    if (this.questions.has(requestId)) return;
    this.options.answer(requestId, { text, answers });
    this.remove(requestId);
  }

  declineQuestion(requestId: string): void {
    // Only an open question: an approval or a choice is settled by `resolve`, never declined.
    if (this.open.get(requestId)?.type !== "question") return;
    if (this.questions.has(requestId)) {
      this.settleHostQuestion(requestId, null);
      return;
    }
    this.options.answer(requestId, { text: QUESTION_DECLINED_REPLY });
    this.remove(requestId);
  }

  setMode(mode: ChatMode): void {
    this.mode = mode;
  }

  reset(): void {
    for (const requestId of [...this.hosts.keys()]) this.resolve(requestId, "deny");
    for (const [requestId, request] of [...this.choices]) this.resolveChoice(requestId, request.fallback);
    for (const requestId of [...this.questions.keys()]) this.settleHostQuestion(requestId, null);
    this.memory.clear();
    if (this.open.size === 0) return;
    this.open.clear();
    this.changed();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** Session-local asks and positive approval memory shared by terminal and fallback. */
export function createChatAskController(options: ChatAskControllerOptions): ChatAskController {
  return new AskController(options);
}
