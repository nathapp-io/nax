/** Compare drawn host state once for every control path, without announcing mounts or resumes. */
import type { SessionMeta } from "@nathapp/nax-agent";
import { useEffect, useRef } from "react";
import { acpModelLabel, type ChatHostState, isChatAcpModel } from "@/chat";
import { sanitizeText } from "./styled-line";
import type { TranscriptEntry } from "./transcript-model";

/** One session's web exposure as the state carries it; every trust field may be absent on legacy metadata. */
type WebMeta = NonNullable<SessionMeta["web"]>;

/** The text a person is told they can act on: what happened, and how to clear it. */
const EXPOSURE_OPENS = "This session read web content";
const EXPOSURE_CLOSES =
  "From now on commands outside the sandbox, git push and full-network Bash ask, even in full mode. Start a new session to clear this.";
const TRUST_ENDED_PREFIX = "web trust ended:";
/** What a trust that a read event with no result entry ended is told: there is no tool to name. */
const UNNAMED_READ = "a web read";

/** What a model is called in a notice: an ACP brain by its label, a native model by its last segment. */
function modelName(model: string): string {
  return isChatAcpModel(model) ? acpModelLabel(model) : model.slice(model.lastIndexOf("/") + 1);
}

function modelNotices(to: string): TranscriptEntry[] {
  return [{ kind: "notice", text: `model: ${modelName(to)}` }];
}

/** Whether the exposure has read the web: the marker the footer and the guard both read. */
function isExposed(web: WebMeta | undefined): boolean {
  const exposedAt = web?.exposedAt;
  return exposedAt !== undefined && exposedAt !== null;
}

/** How many read events the session has counted; absent count is zero, so nothing was vouched for. */
function readCountOf(web: WebMeta | undefined): number {
  return web?.readCount ?? 0;
}

/**
 * Whether the person vouched for everything read so far — the exposure's own `isTrusted` rule,
 * restated on the stored fields. An absent count or grant is NOT trusted: legacy metadata that
 * predates the trust fields must not read as a session the person trusted.
 */
function isTrusted(web: WebMeta | undefined): boolean {
  const readCount = web?.readCount;
  const trustedThrough = web?.trustedThrough;
  if (!isExposed(web) || typeof readCount !== "number" || typeof trustedThrough !== "number") return false;
  return readCount > 0 && trustedThrough === readCount;
}

/**
 * One read as the person is shown it. Title and URL are web content, so both are sanitised here:
 * a page that carried an escape sequence cannot leave the alternate screen through a notice.
 */
function readDetail(read: NonNullable<WebMeta["reads"]>[number]): string {
  return ` (${sanitizeText(read.title)} - ${sanitizeText(read.url)})`;
}

/** The newest read the session kept, or none when its newest read event returned nothing. */
function newestRead(web: WebMeta): NonNullable<WebMeta["reads"]>[number] | undefined {
  return web.reads?.at(-1);
}

/** The newest read the person did not vouch for: the one the grant stopped covering. */
function newestUnvouchedRead(web: WebMeta): NonNullable<WebMeta["reads"]>[number] | undefined {
  const vouchedThrough = web.trustedThrough ?? 0;
  return web.reads?.filter((read) => read.seq > vouchedThrough).at(-1);
}

/** The one notice a session that has just read the web gets: why the next commands will ask. */
function exposureNotice(web: WebMeta): TranscriptEntry {
  const newest = newestRead(web);
  const detail = newest === undefined ? "" : readDetail(newest);
  return { kind: "notice", text: `${EXPOSURE_OPENS}${detail}. ${EXPOSURE_CLOSES}` };
}

/** The one notice a session whose grant a read ended gets: trust ended, and what ended it. */
function trustEndedNotice(web: WebMeta): TranscriptEntry {
  const newest = newestUnvouchedRead(web);
  const tool = newest?.tool ?? UNNAMED_READ;
  const detail = newest === undefined ? "" : readDetail(newest);
  return { kind: "notice", text: `${TRUST_ENDED_PREFIX} ${tool} returned new content${detail}` };
}

/**
 * What a web exposure that changed within one session says: becoming exposed is announced once,
 * and so is a read that ends a grant the person gave. A read that neither exposes the session nor
 * ends a grant says nothing — the footer's marker already carries it.
 */
function webNotices(from: WebMeta | undefined, to: WebMeta | undefined): TranscriptEntry[] {
  if (to === undefined) return [];
  if (!isExposed(from) && isExposed(to)) return [exposureNotice(to)];
  if (isTrusted(from) && readCountOf(to) > (to.trustedThrough ?? 0)) return [trustEndedNotice(to)];
  return [];
}

export function useSwitchNotices(state: ChatHostState, append: (entry: TranscriptEntry) => void): void {
  const { sessionId, model, mode } = state;
  const web = state.meta.web;
  const previous = useRef({ sessionId, model, mode, web });
  useEffect(() => {
    const last = previous.current;
    previous.current = { sessionId, model, mode, web };
    if (last.sessionId !== sessionId) return;
    if (last.model !== model) for (const entry of modelNotices(model)) append(entry);
    if (last.mode !== mode) append({ kind: "notice", text: `mode: ${mode}` });
    for (const entry of webNotices(last.web, web)) append(entry);
  }, [sessionId, model, mode, web, append]);
}
