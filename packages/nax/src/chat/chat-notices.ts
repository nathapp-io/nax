/**
 * The host's own notices, and which of them speak for the turn the session last ran.
 *
 * US-006: a resumed session whose final user message nothing answered says so once — unless the
 * host recorded the interruption itself, which is evidence about that turn. The other notices a
 * host carries are about how the session was *opened*: an ACP agent that could not resume and
 * started fresh, a handoff capped at its character budget, web tools turned off, a switch that
 * rolled back onto a new session. None of them says anything about how the last turn ended, so
 * none may silence the unknown-outcome fallback.
 */

/** The resume notice a session whose last turn was interrupted carries. */
export const CHAT_INTERRUPTED_NOTICE = "The last turn was interrupted. Send a message to continue it.";

/**
 * Whether a host notice records what became of the session's last turn (US-006). Only the
 * interruption notice does today; a future notice that records another outcome belongs here too,
 * and the opening notices named above never do.
 */
export function isOutcomeNotice(notice: string | undefined): boolean {
  return notice === CHAT_INTERRUPTED_NOTICE;
}
