/**
 * Idle compaction for the chat screen (chat-job-panel US-007).
 *
 * A chat can sit idle for a long time, and nothing used to react to that: the native session
 * compacted only when its own history reached the configured cap. This hook arms the compactor
 * in `chat-compaction.ts` on every render and hands it the chat as it stands — idle or
 * mid-turn, the person-turn key, the first running job (if any), the footer's context reading, and whether the model
 * is an ACP agent (which owns its context, so it is never armed).
 *
 * The compaction itself is the screen's own `compactTurn`, so a background compaction draws the
 * working line, the notices and the turn slot exactly as `/compact` does. This module therefore
 * holds no compaction logic of its own: it only decides *when*.
 */
import { useEffect, useRef } from "react";
import { type ChatHost, createIdleCompactor, type IdleCompactor, isChatAcpModel } from "@/chat";

export interface UseIdleCompactInput {
  readonly host: ChatHost;
  /** How long the chat sits idle before compacting; 0 turns it off. */
  readonly delayMs: number;
  readonly turnRunning: boolean;
  /** The open session; a switch gives the resumed session its own idle stretch. */
  readonly sessionId: string;
  /** Person sends so far (host-generated sends excluded); a send ends the idle stretch. */
  readonly userTurns: number;
  /** The footer's context reading; absent until a usage event reports one. */
  readonly contextTokens?: number;
  readonly compact: () => Promise<void>;
  readonly note: (text: string) => void;
}

/** What the screen calls when the compactor reports a reason. */
interface DueHandlers {
  readonly compact: () => Promise<void>;
  readonly note: (text: string) => void;
}

/**
 * The first running job's id, or undefined when no job runs. It only shapes the reason text
 * and the armed timer's identity; a job is not required to compact.
 */
function runningJobId(host: ChatHost): string | undefined {
  return host.jobs?.running()[0]?.id;
}

/**
 * Compact the native chat once per person turn after `delayMs` of idle time (US-007).
 *
 * The compactor is built once per mount, so its fired-turn history and its armed timer survive
 * ordinary re-renders — a stream delta must not restart the delay. That also means `delayMs` is
 * read once: it comes from the loaded config, which does not change under a running screen. The
 * latest `compact` and `note` are held in refs, because the timer fires long after the render
 * that armed it and must call the screen's newest closures. `update` runs on every render: it is
 * how the compactor learns that the turn ended, the job started or stopped, or the context grew enough to
 * qualify.
 */
export function useIdleCompact(input: UseIdleCompactInput): void {
  const { host, delayMs, turnRunning, sessionId, userTurns, contextTokens, compact, note } = input;
  const due = useRef<DueHandlers>({ compact, note });
  due.current = { compact, note };
  const compactor = useRef<IdleCompactor | undefined>(undefined);
  compactor.current ??= createIdleCompactor({
    delayMs,
    onDue: (reason) => {
      due.current.note(`idle compact: ${reason}`);
      void due.current.compact();
    },
  });
  useEffect(() => () => compactor.current?.dispose(), []);
  const jobId = runningJobId(host);
  compactor.current.update({
    idle: !turnRunning,
    turnKey: `${sessionId}#${userTurns}`,
    ...(jobId === undefined ? {} : { runningJobId: jobId }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    acp: isChatAcpModel(host.current().model),
  });
}
