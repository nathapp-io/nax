/**
 * Opening rows shared by the screen's initial render and session-id transitions.
 *
 * US-006: opening a session again says what became of the turn it last ran. A failure this
 * mount watched is named by its own row, and a session whose final user message nothing
 * answered says so once — unless the host recorded the interruption itself, which is the one
 * notice that speaks for the turn. A notice about how the session was opened (a fresh ACP
 * fallback, a capped handoff) says nothing about the turn and stays out of that decision.
 * Only the last top-level outcome is remembered, and nothing here decides to send anything:
 * the recovered turn is the user's to edit or resend.
 */
import type { SessionEvent } from "@nathapp/nax-agent";
import { type ChatHistory, type ChatHost, isOutcomeNotice, sessionTitleText } from "@/chat";
import type { McpServerEvent } from "@/mcp";
import { lastTurnUnanswered, replayHistory } from "./history-replay";
import { catalogMenuEntries } from "./slash-menu";
import type { TranscriptEntry } from "./transcript-model";

/** How a top-level turn failed, in the terms the row that closes the transcript names it. */
export type TurnFailureKind = "fail-auth" | "other";

/**
 * What one mounted screen remembers about a session's last top-level turn, kept for the life
 * of the mount: a failure worth naming the next time the session is opened, or an outcome
 * that already supersedes one. A session the screen holds no memory of has an unknown last
 * outcome — the case a fresh launch reads conservatively.
 */
export type TurnMemory = { readonly kind: "failure"; readonly failure: TurnFailureKind } | { readonly kind: "ended" };

/** What a failed turn's row says: a credential failure names the model command, any other the edit key. */
const AUTH_FAILED = "Auth failed · /model";
const TURN_FAILED = "Turn failed · Up to edit";
/** The provider error code that marks a credential failure rather than a turn's own fault. */
const FAIL_AUTH = "fail-auth";

/** What a resumed turn says when nothing recorded how it ended. */
const UNANSWERED_TEXT = "No reply recorded · check /model";

/** Teardown (`closed`) is not a connection status. */
function lastServerEvent(events: readonly McpServerEvent[], id: string): McpServerEvent | undefined {
  return events.findLast((event) => event.serverId === id);
}

/**
 * The welcome row. Its command and skill counts come from `catalogMenuEntries`, one per name,
 * so they match the rows `/` lists and the counts `/help` gives: a skill two packages both
 * declare is one skill.
 */
export function welcomeEntry(host: Partial<Pick<ChatHost, "catalog" | "mcp">>): TranscriptEntry {
  const catalog = host.catalog;
  const listed = catalogMenuEntries(catalog);
  const servers = host.mcp?.servers ?? [];
  const events = host.mcp?.events() ?? [];
  return {
    kind: "welcome",
    skills: listed.skills.length,
    commands: listed.commands.length,
    agents: catalog?.agents.length ?? 0,
    mcpServers: servers.length,
    mcpConnected: servers.filter((server) => lastServerEvent(events, server.id)?.kind === "connected").length,
    mcpNotLocked: servers.filter((server) => !server.locked).length,
    // The lock withholds tools while providers resolve at session open, which can be after this row
    // is built; whatever is known now is counted, and `/mcp` stays the live view.
    mcpWithheld: host.mcp?.withheld().length ?? 0,
  };
}

/** The row a failed turn closes the transcript with: what happened, and the way out. */
export function failureEntry(kind: TurnFailureKind): TranscriptEntry {
  return { kind: "error", text: kind === FAIL_AUTH ? AUTH_FAILED : TURN_FAILED };
}

/**
 * How a top-level turn end failed, or undefined when it did not. An errored outcome without
 * an error object is still a failure — the row names what the user can do, never a gap.
 */
export function failureKindOf(event: Extract<SessionEvent, { type: "turn_end" }>): TurnFailureKind | undefined {
  if (event.status !== "errored") return undefined;
  return event.error?.code === FAIL_AUTH ? "fail-auth" : "other";
}

/**
 * What the opening transcript says about the turn the session last ran. A failure this mount
 * watched is named; a known outcome supersedes it and leaves nothing to say; and a session
 * whose last outcome is unknown says so only when a user message is what stands unanswered
 * and the host recorded nothing about that turn — see `isOutcomeNotice` for what counts.
 */
function lastTurnEntries(input: {
  readonly history: ChatHistory;
  readonly memory: TurnMemory | undefined;
  /** The host's own notice records how the last turn ended, so it explains the turn itself. */
  readonly outcomeRecorded: boolean;
}): readonly TranscriptEntry[] {
  if (input.memory?.kind === "failure") return [failureEntry(input.memory.failure)];
  if (input.memory !== undefined || input.outcomeRecorded) return [];
  return lastTurnUnanswered(input.history) ? [{ kind: "notice", text: UNANSWERED_TEXT }] : [];
}

export function sessionTranscript(host: ChatHost, memory?: TurnMemory): readonly TranscriptEntry[] {
  const history = host.history?.() ?? { messages: [] };
  const replayed = replayHistory(history);
  const rows = [welcomeEntry(host), ...replayed];
  if (replayed.length > 0) {
    const { meta, sessionId } = host.current();
    rows.push({ kind: "notice", text: `resumed ${sessionTitleText(meta.title, sessionId)}` });
  }
  rows.push(...lastTurnEntries({ history, memory, outcomeRecorded: isOutcomeNotice(host.notice()) }));
  return rows;
}

/** What an empty input offers once the session holds a conversation, in place of the starter example. */
export const CONTINUE_HINT = "Continue the conversation · / for commands";

/**
 * The empty input's hint for these rows: `CONTINUE_HINT` once a message is in the transcript
 * (a resumed history, or one sent here), otherwise none, so the input keeps its starter example.
 */
export function idleInputHint(entries: readonly TranscriptEntry[]): string | undefined {
  return entries.some((entry) => entry.kind === "user" || entry.kind === "skill") ? CONTINUE_HINT : undefined;
}
