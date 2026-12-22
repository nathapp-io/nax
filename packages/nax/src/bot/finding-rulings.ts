/** Deterministic, writer-authorized keyword rulings on the bot's own finding threads. */
import { errorMessage } from "@nathapp/nax-agent/internal";
import {
  type ForgeDeps,
  isNaxBotMarkerKey,
  ownComments,
  replyToThread,
  resolveThread,
  withNaxBotMarker,
} from "@/forge";
import type { PrComment, PrRef, PrThread } from "@/forge/pr-types";
import { getLogger } from "@/logger";
import type { BotSettledRuling } from "@/prompts";
import { type FindingTrigger, isBlockingFinding, readFindingThreadFacts } from "@/workflow/blocking-findings";
import { type PrRuling, renderRulingEcho } from "../workflow/item-threads";
import { parseRulingKeyword, type RulingKeyword } from "../workflow/ruling-keyword";
import { parseChainRuling } from "./chain-rulings";
import { earlierIssue } from "./post-earlier";
import { earlierKey } from "./render";
import type { FindingOccurrence } from "./rulings";

export interface FindingRulingsInput {
  readonly ref: PrRef;
  readonly login: string;
  readonly threads: readonly PrThread[];
  readonly deps: ForgeDeps;
  readonly cwd: string;
  readonly isWriter: (comment: PrComment) => Promise<boolean>;
}

type FindingRulingEntry = {
  readonly threadId: string;
  readonly ruling: BotSettledRuling;
  /** A bot fix reply after this ruling closed the confirmed work. */
  readonly fixClosed?: boolean;
};
export interface FindingRulingsOutcome {
  readonly settled: readonly FindingRulingEntry[];
  readonly confirmed: readonly FindingRulingEntry[];
  readonly echoed: number;
  readonly failed: number;
}

export const _findingRulingsDeps = { replyToThread, resolveThread, getLogger };

/** Stable echo identity, separate from earlier-finding verdict replies. */
export function findingRulingKey(threadId: string): string {
  return `fr-${earlierKey(threadId).slice(2)}`;
}

function warn(message: string, thread: PrThread, error: unknown): void {
  _findingRulingsDeps.getLogger()?.warn("bot-rulings", `[bot-rulings] ${message}`, {
    threadId: thread.id,
    error: errorMessage(error),
  });
}

interface FindingRulingCandidate {
  readonly keyword: RulingKeyword;
  readonly reply: PrComment;
  readonly index: number;
  readonly advisorWaiver?: true;
}

/** A ruling that reconfirms the finding: the work stands, so the finding is not settled. */
export function isConfirmingRuling(ruling: Pick<RulingKeyword, "disposition">): boolean {
  return ruling.disposition === "confirmed" || ruling.disposition === "verified";
}

const CHAIN_RULING_KEY_PREFIX = "cr-";

/** Index of the newest own chain ruling comment of the given outcome on the thread; -1 when none. */
export function newestOwnChainIndex(login: string, thread: PrThread, outcome?: "held"): number {
  let newest = -1;
  for (const own of ownComments(thread.comments, login)) {
    if (!own.key.startsWith(CHAIN_RULING_KEY_PREFIX)) continue;
    const parsed = parseChainRuling(own.comment.body);
    if (parsed === null || (outcome !== undefined && parsed.outcome !== outcome)) continue;
    newest = Math.max(newest, thread.comments.indexOf(own.comment));
  }
  return newest;
}

/** The advisor's waived ruling when `comment` is an own chain ruling comment that waives; otherwise null. */
function ownChainWaiver(key: string, comment: PrComment): RulingKeyword | null {
  if (!key.startsWith(CHAIN_RULING_KEY_PREFIX)) return null;
  const parsed = parseChainRuling(comment.body);
  return parsed?.outcome === "waived" ? { disposition: "waived", reason: parsed.text } : null;
}

/**
 * The newest ruling reply: a non-own reply whose first line is a ruling keyword and whose author may rule. An own advisor
 * chain ruling (`cr-` key, outcome waived) counts as a waived ruling without a permission check; every
 * other own comment (openers, echoes, fix replies) never counts, and a reply whose permission cannot be read denies only
 * itself.
 */
export async function latestFindingRuling(
  input: Pick<FindingRulingsInput, "login" | "isWriter">,
  thread: PrThread,
): Promise<FindingRulingCandidate | null> {
  const own = new Map(ownComments(thread.comments, input.login).map(({ comment, key }) => [comment, key]));
  for (let index = thread.comments.length - 1; index > 0; index--) {
    const reply = thread.comments[index];
    if (!reply) continue;
    const ownKey = own.get(reply);
    if (ownKey !== undefined) {
      const waived = ownChainWaiver(ownKey, reply);
      if (waived) return { keyword: waived, reply, index, advisorWaiver: true };
      continue;
    }
    const keyword = parseRulingKeyword(reply.body);
    if (!keyword) continue;
    try {
      if (await input.isWriter(reply)) return { keyword, reply, index };
    } catch (error) {
      // Authorization failure denies this reply, not an earlier authorized ruling.
      warn("Could not check finding ruling permission", thread, error);
    }
  }
  return null;
}

async function echo(input: FindingRulingsInput, thread: PrThread, ruling: PrRuling): Promise<boolean> {
  try {
    const body = withNaxBotMarker(renderRulingEcho(ruling), findingRulingKey(thread.id));
    await _findingRulingsDeps.replyToThread(input.ref, thread, body, input.deps, input.cwd);
    return true;
  } catch (error) {
    warn("Could not echo finding ruling", thread, error);
    return false;
  }
}

async function resolve(input: FindingRulingsInput, thread: PrThread): Promise<boolean> {
  try {
    await _findingRulingsDeps.resolveThread(input.ref, thread, input.deps, input.cwd);
    return true;
  } catch (error) {
    warn("Could not resolve settled finding", thread, error);
    return false;
  }
}

/**
 * Whether every review that raised this key gave it an inline anchor, so the key's live thread is the
 * thread each one reopens. Occurrences are grouped by their raising review: one review may report the
 * same finding with and without a line, and its inline entry already owns the reopened thread, while an
 * independent summary-only raise — a carry from another worker, say — is one the old thread never
 * reopened for and must not borrow that thread's historical resolution.
 */
export function everyOccurrenceInline(occurrences: readonly FindingOccurrence[] | undefined, key: string): boolean {
  const matching = (occurrences ?? []).filter((occurrence) => occurrence.key === key);
  if (matching.length === 0) return false;
  const inlineByReview = new Map<string | undefined, boolean>();
  for (const occurrence of matching) {
    const inline = occurrence.file !== undefined && occurrence.line !== undefined;
    inlineByReview.set(occurrence.raisedBy, (inlineByReview.get(occurrence.raisedBy) ?? false) || inline);
  }
  return [...inlineByReview.values()].every(Boolean);
}

/**
 * Whether an open finding thread would block readiness under `blocking`. A thread whose finding the
 * policy never blocks on (a minor, a `manual` class, a `fix-gap` origin) cannot veto the shared key:
 * it lifts nothing itself, so withholding a settled sibling's key would hold a PR on work the policy
 * does not ask for. Facts the thread cannot state fail closed.
 */
export function vetoesSharedKey(thread: PrThread, blocking: readonly FindingTrigger[]): boolean {
  const first = thread.comments[0];
  if (first === undefined) return true;
  return isBlockingFinding(readFindingThreadFacts(earlierIssue(thread)), blocking);
}

/** Only the bot's own matching fix reply after the latest confirmation can close that work. */
export function closingFix(
  login: string,
  thread: PrThread,
  { key, index }: { key: string; index: number },
): PrComment | undefined {
  if (!thread.resolved) return undefined;
  return ownComments(thread.comments.slice(index + 1), login).findLast((own) => own.key === `fix-${key}`)?.comment;
}

async function recordThread(
  input: FindingRulingsInput,
  thread: PrThread,
  { key, candidate }: { key: string; candidate: FindingRulingCandidate },
) {
  const { keyword, reply, index } = candidate;
  const ruling: BotSettledRuling = {
    id: key,
    kind: "finding",
    issue: earlierIssue(thread).split(/\r?\n/)[0] ?? "",
    ...keyword,
  };
  const confirming = isConfirmingRuling(keyword);
  let echoed = 0;
  let failed = 0;
  if (!thread.resolved) {
    const hasEcho = ownComments(thread.comments.slice(index + 1), input.login).some(
      (own) => own.key === findingRulingKey(thread.id),
    );
    if (!hasEcho && !candidate.advisorWaiver) {
      if (await echo(input, thread, { ...keyword, itemKey: key, itemId: key, by: reply.author })) echoed++;
      else failed++;
    }
    if (!confirming && !(await resolve(input, thread))) failed++;
  }
  const fixClosed = confirming && closingFix(input.login, thread, { key, index }) !== undefined;
  return { entry: { threadId: thread.id, ruling, ...(fixClosed && { fixClosed: true }) }, confirming, echoed, failed };
}

/** Echo/resolve failures are presentation failures: authorized rulings still apply. */
export async function recordFindingRulings(input: FindingRulingsInput): Promise<FindingRulingsOutcome> {
  const settled: FindingRulingEntry[] = [];
  const confirmed: FindingRulingEntry[] = [];
  let echoed = 0;
  let failed = 0;
  for (const thread of input.threads) {
    const opener = ownComments(thread.comments.slice(0, 1), input.login)[0];
    if (!opener?.key.startsWith("f-") || !isNaxBotMarkerKey(opener.key)) continue;
    const candidate = await latestFindingRuling(input, thread);
    if (!candidate) continue;
    const recorded = await recordThread(input, thread, { key: opener.key, candidate });
    (recorded.confirming ? confirmed : settled).push(recorded.entry);
    echoed += recorded.echoed;
    failed += recorded.failed;
  }
  return { settled, confirmed, echoed, failed };
}
