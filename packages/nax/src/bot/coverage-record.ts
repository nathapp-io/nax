/**
 * The bot review's coverage record: which required files it did not read, at the head it reviewed.
 *
 * The summary lists the same files for a human; this record is the machine-readable copy the
 * readiness gate reads back (US-013/US-014), so the two must never be able to disagree.
 *
 * The payload is one base64 JSON block, the grammar the bot's carried-findings record uses, because a
 * changed file's path is arbitrary text: the earlier `` - `path` `` list could not carry a backtick or a
 * newline (M14). The legacy list form is still read, so a record written before this change keeps working.
 */

import { errorMessage } from "@nathapp/nax-agent/internal";
import { editComment, hasNaxWorkflowMarker, postPrComment, stripNaxBotMarkers, withNaxBotMarker } from "@/forge";
import { getLogger } from "@/logger";
import { MIXED_CASE_OBJECT_ID_SOURCE } from "@/utils/git-object-id";
import type { PostReviewInput } from "./post";

export const COVERAGE_RECORD_KEY = "w-coverage";

export interface CoverageRecord {
  readonly headSha: string;
  readonly uncovered: readonly string[];
}

const HEADING = new RegExp(
  String.raw`^Review coverage at (${MIXED_CASE_OBJECT_ID_SOURCE}): (\d+) required file\(s\) not read$`,
);
const FILE_LINE = /^- `([^`]+)`$/;
const PAYLOAD_LINE = /^<!-- nax-bot:coverage v1 (.*?) -->$/;
/** Padded, canonical base64 in whole groups — the only form `encode` writes. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function heading(headSha: string, count: number): string {
  return `Review coverage at ${headSha}: ${count} required file(s) not read`;
}

/** The payload as the record writes it: canonical base64 of the record's own JSON. */
function encode(record: CoverageRecord): string {
  const { headSha, uncovered } = record;
  return Buffer.from(JSON.stringify({ headSha, uncovered }), "utf8").toString("base64");
}

/** The rendered body: the heading, then the payload line. Every record carries one, empty included. */
export function renderCoverageRecord(record: CoverageRecord): string {
  return `${heading(record.headSha, record.uncovered.length)}\n<!-- nax-bot:coverage v1 ${encode(record)} -->`;
}

/**
 * The file lines that follow a legacy heading; anything that is not one ends the list. What is left over
 * is checked by the caller, so a body that carries more than the record is not read as one.
 */
function fileLines(lines: readonly string[]): { files: string[]; rest: readonly string[] } {
  const files: string[] = [];
  let index = 0;
  for (; index < lines.length; index++) {
    const match = FILE_LINE.exec(lines[index] ?? "");
    if (match?.[1] === undefined) break;
    files.push(match[1]);
  }
  return { files, rest: lines.slice(index) };
}

/** A filename as the payload holds it, or undefined when the value is not one. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * The record a payload line names, or undefined when it is not one this module can hold whole: the
 * encoding must be canonical, the JSON must be an object with a string `headSha` and a string-array
 * `uncovered`, and both must agree with the heading the reader cross-checks them against.
 */
function readPayload(base64: string, headSha: string, declared: number): CoverageRecord | undefined {
  // `Buffer.from` skips characters it cannot decode, so the payload must be the canonical form first.
  if (!BASE64.test(base64)) return undefined;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof decoded !== "object" || decoded === null) return undefined;
  const item = decoded as Record<string, unknown>;
  if (typeof item.headSha !== "string" || item.headSha !== headSha) return undefined;
  if (!isStringArray(item.uncovered) || item.uncovered.length !== declared) return undefined;
  return { headSha: item.headSha, uncovered: item.uncovered };
}

/** The payload form: the line after the heading, and nothing but blank lines after it. */
function payloadRecord(tail: readonly string[], headSha: string, declared: number): CoverageRecord | null {
  const payload = PAYLOAD_LINE.exec(tail[0] ?? "");
  if (payload?.[1] === undefined) return null;
  if (tail.slice(1).some((line) => line.trim() !== "")) return null;
  return readPayload(payload[1], headSha, declared) ?? null;
}

/**
 * Read a raw or forge-marked body back. The heading, its declared count and what follows must all agree
 * — the payload when the body carries one, the legacy file lines otherwise — and the tail must be empty,
 * so a truncated or edited body reads as no record at all rather than as a claim that fewer files went
 * unread.
 */
export function parseCoverageRecord(body: string): CoverageRecord | null {
  const lines = stripNaxBotMarkers(body).split(/\r?\n/);
  const start = lines.findIndex((line) => HEADING.test(line));
  if (start === -1) return null;
  const [, headSha, declared] = HEADING.exec(lines[start] ?? "") ?? [];
  if (headSha === undefined || declared === undefined) return null;
  const tail = lines.slice(start + 1);
  if (PAYLOAD_LINE.test(tail[0] ?? "")) return payloadRecord(tail, headSha, Number(declared));
  const { files: uncovered, rest } = fileLines(tail);
  if (uncovered.length !== Number(declared)) return null;
  if (rest.some((line) => line.trim() !== "")) return null;
  return { headSha, uncovered };
}

/**
 * Only a real code review of a workflow PR has coverage to record: a static (untrusted) review reads
 * nothing by design, and a conversation-only review owes no file a look.
 */
export function recordsCodeReview(input: PostReviewInput): boolean {
  if (input.staticMode || input.scope === "conversation-only") return false;
  return hasNaxWorkflowMarker(input.info.body);
}

/**
 * The record a later readiness check reads back (US-013/US-014): the head this review looked at and the
 * required files it did not read. The summary lists the same files, so the two can never disagree.
 *
 * Best-effort: the record is a claim *about* the review. A forge that refuses the write must not turn a
 * completed review into a failed one, so the failure is logged and the outcome left alone. It is
 * reported separately (B2), because the reviewed head must not advance on a record this head never
 * replaced: the next default review of an advanced head is conversation-only and could never write it.
 */
export async function postCoverageRecord(input: PostReviewInput): Promise<boolean> {
  if (!recordsCodeReview(input)) return true;
  try {
    const body = withNaxBotMarker(
      renderCoverageRecord({ headSha: input.info.headSha, uncovered: input.unreadFiles ?? [] }),
      COVERAGE_RECORD_KEY,
    );
    // Concurrent first reviews can both post. Keep every copy in sync so a full review repairs
    // unreadable or conflicting records without depending on the forge's comment order.
    const own = input.own.filter(({ key, threadId }) => key === COVERAGE_RECORD_KEY && threadId === undefined);
    if (own.length === 0) await postPrComment(input.ref, body, input.deps, input.cwd);
    else await Promise.all(own.map(({ comment }) => editComment(input.ref, comment, body, input.deps, input.cwd)));
    return true;
  } catch (cause) {
    getLogger()?.warn("bot-post", "Could not write the review coverage record", {
      pr: input.ref.number,
      error: errorMessage(cause),
    });
    return false;
  }
}
