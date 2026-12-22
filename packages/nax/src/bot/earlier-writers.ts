/** US-007: only the bot's own text and replies from writers reach the reviewer. */
import type { PrComment, PrThread, WriterCheck } from "@/forge";

/** The bot's own comments and any reply the writer check accepts, in forge order. */
async function keptComments(
  comments: readonly PrComment[],
  login: string,
  isWriter: WriterCheck,
): Promise<PrComment[]> {
  const kept = await Promise.all(
    comments.map(async (comment) => {
      // The bot never asks about itself: its opener and its echoes are what the thread is about.
      if (comment.author === login) return comment;
      return (await isWriter({ login: comment.author, id: comment.authorId })) ? comment : undefined;
    }),
  );
  return kept.filter((comment): comment is PrComment => comment !== undefined);
}

/**
 * A thread as the reviewer may read it: the bot's own comments are kept without a permission read, and
 * a reply from anyone else is kept only when the writer check accepts it. Metadata and comment order
 * survive; a rejected reply is dropped, never the thread.
 */
export async function writerEarlier(
  threads: readonly PrThread[],
  login: string,
  isWriter: WriterCheck,
): Promise<PrThread[]> {
  return Promise.all(
    threads.map(async (thread) => ({
      ...thread,
      comments: await keptComments(thread.comments, login, isWriter),
    })),
  );
}

export interface EarlierReviewInput {
  /** `items.earlier`: the own finding threads the reviewer may still answer. */
  readonly earlier: readonly PrThread[];
  readonly ownFindingThreads: readonly PrThread[];
  readonly settledIds: ReadonlySet<string>;
  /** `findings.confirmed`; active means `!fixClosed`. `FindingRulingEntry` is file-local, so structural. */
  readonly confirmed: readonly { readonly threadId: string; readonly fixClosed?: boolean }[];
  readonly login: string;
  readonly isWriter: WriterCheck;
}

export interface EarlierReview {
  /** The writer-filtered threads the review prompt and `postEarlier` read. */
  readonly threads: PrThread[];
  /** Every comment of those same threads before filtering, so `itemFixedBlocked` still sees raw text. */
  readonly unfilteredComments: PrComment[];
}

/**
 * The own finding threads one review reads: earlier minus settled, plus the own threads a later
 * confirmation restored, each at most once. The same selection yields both the filtered threads the
 * reviewer sees and the unfiltered comments the item guard reads.
 */
export async function earlierForReview(input: EarlierReviewInput): Promise<EarlierReview> {
  const activeConfirmedIds = new Set(
    input.confirmed.filter(({ fixClosed }) => !fixClosed).map(({ threadId }) => threadId),
  );
  // Triage omits resolved threads, but a later confirmation can restore their fix work.
  const selected = [
    ...new Map(
      [
        ...input.earlier.filter(({ id }) => !input.settledIds.has(id)),
        ...input.ownFindingThreads.filter(({ id }) => activeConfirmedIds.has(id)),
      ].map((thread) => [thread.id, thread]),
    ).values(),
  ];
  return {
    threads: await writerEarlier(selected, input.login, input.isWriter),
    unfilteredComments: selected.flatMap((thread) => thread.comments),
  };
}
