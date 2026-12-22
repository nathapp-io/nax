/**
 * The queue's contract: what a caller may ask of the memory outbox, and what a pull may read.
 *
 * It lives apart from `outbox.ts` — which owns the mechanics, the lock and the claim protocol —
 * because the contract is what the sync, the operations and the CLI are written against, and
 * because the queue file sits at the source size limit. `outbox.ts` re-exports every name here,
 * so a caller still imports the queue's whole surface from one module.
 */
import type { MemoryOutboxEntry } from "./outbox-entry.ts";
import type { MemoryDiscardOutcome, MemoryRequeueOptions, MemoryRequeueOutcome } from "./outbox-recovery.ts";
import type { MemoryWriteRequest } from "./provider-types.ts";

/** The write the caller hands over: it owns the content, the outbox may own the ids. */
export type OutboxRequest = Omit<MemoryWriteRequest, "clientId"> & {
  clientId?: string;
  /** The client id of an entry this one must not be delivered before. */
  awaits?: string;
};

/** What a pull may overwrite, read in one pass under the outbox lock. */
export interface MemoryPullHolds {
  /** Keys of every readable entry that is not `rejected`: what heldKeys() answers. */
  readonly keys: ReadonlySet<string>;
  /** Full paths of the entry files that could not be read as an entry, in sequence order. */
  readonly unreadable: readonly string[];
}

/** The durable queue of unacknowledged writes. */
export interface MemoryOutbox {
  /**
   * Take one write, stamped with its sequence. A request the queue cannot carry is refused
   * before any file is written: `MEMORY_WRITE_REFUSED` for a reason past
   * `MEMORY_FORGET_REASON_MAX_CHARS` (or empty, or spanning lines) and
   * `MEMORY_CLIENT_ID_INVALID` for an id that is not one — its own client id, or the id it
   * `awaits`.
   */
  enqueue(request: OutboxRequest): Promise<MemoryOutboxEntry>;
  /** Dispatch snapshots recover claims and scan under the writer lock; display reads stay nonblocking. */
  list(options?: { readonly dispatch?: boolean }): Promise<MemoryOutboxEntry[]>;
  listInvalid(): Promise<string[]>;
  remove(clientId: string): Promise<void>;
  /**
   * The entry the outbox holds under `clientId` right now, read from its file; `undefined` when
   * it holds no matching filename. A matching but unreadable or malformed entry throws rather
   * than authorizing dispatch by pretending it was delivered. A caller's `list` is a snapshot.
   */
  held(clientId: string): Promise<MemoryOutboxEntry | undefined>;
  /**
   * Remove an entry only while it still holds a **rejected** entry, answering whether it did.
   *
   * The entry file is claimed by rename and its content read there, so the entry that is
   * removed is the one that was checked: a `queued` entry (put back by `requeue` between a
   * caller's listing and this call) is renamed back untouched. Removing a requeued retry would
   * throw away a write nobody has delivered.
   *
   * An `uncertain` entry is never removed here: it is the operator's note, and only `requeue` or
   * `discard` may decide what becomes of it.
   */
  removeIfRejected(clientId: string): Promise<boolean>;
  /**
   * Drop an undelivered entry for good — `rejected`, or `uncertain` — and refuse the writes that
   * wait on it. This is what the operator's `discard` runs on: both states hold a write nothing
   * will send again, so both are the operator's to drop.
   *
   * The claim protocol is `removeIfRejected`'s, for the same reason: the entry file is claimed
   * by rename and read there, so the entry that is removed is the one that was checked, and a
   * `queued` entry (put back by `requeue` between a caller's listing and this call) is renamed
   * back untouched rather than thrown away as a write nobody delivered.
   *
   * The writes waiting on it are refused in the same lock, and so are the writes waiting on
   * those. Removing the entry leaves them with an id the outbox no longer holds, which a drain
   * reads as "delivered, there is nothing left to wait for" — the one reading the `awaits` link
   * exists to prevent, because the dropped write's delivery was never proven. A discard therefore
   * cancels its dependent retirements instead of releasing them, with the reason that names it.
   */
  discardUndelivered(clientId: string): Promise<MemoryDiscardOutcome>;
  /**
   * Mark an entry as one whose dispatch may have been committed: `MEMORY_OP_TIMEOUT_MS` fired on
   * a non-replayable write, or its provider failed it without an answer. The reason replaces
   * whatever the entry carried (the request's own reason moves to `requestReason`, as a rejection
   * does) and the payload is untouched.
   *
   * The entry is neither queued nor deleted on purpose. Queued would make the next sync send it
   * again — the duplicate this exists to prevent — and deleting it would throw away the operator's
   * note. It keeps its key too, so no later write of the same note is dispatched on the guess
   * that this one failed; `nax memory requeue` puts it back in the queue once a human decides the
   * duplicate risk is acceptable, and `nax memory discard` drops it.
   *
   * The entry file is read strictly: an I/O failure propagates, and content that is not an entry
   * throws `MEMORY_OUTBOX_INVALID` without rewriting the file. A mark that could not be persisted
   * must reach the caller, because skipping the file would leave the write `queued` on disk while
   * the caller reported it held. A client id the outbox holds no file for is a no-op.
   */
  markUncertain(clientId: string, reason: string): Promise<void>;
  /**
   * Mark an entry as refused for good, with the reason the provider gave. Read and rewritten
   * like `markUncertain`: an unreadable entry file throws rather than being skipped, and a client
   * id the outbox holds no file for is a no-op.
   */
  markRejected(clientId: string, reason: string): Promise<void>;
  /**
   * Count one bad response against a queued entry and keep its message; answers the entry's new
   * count, or 0 when the outbox holds no entry under that id. The entry file is read strictly —
   * an I/O failure propagates and content that is not an entry throws `MEMORY_OUTBOX_INVALID` —
   * so a response is never counted against a file the outbox could not read. Delivery removes
   * the entry, so a count never outlives a success.
   */
  recordBadResponse(clientId: string, error: string): Promise<number>;
  /**
   * Put an undelivered entry back in the queue as it was taken: its own reason restored, the
   * rejection (or the unknown-delivery hold) and any bad-response count dropped. A queued or
   * absent entry is left alone.
   *
   * The state is read here, inside the outbox lock, rather than taken from the caller's listing:
   * a sync may have marked the entry `uncertain` since that read, and requeueing such a write
   * sends one that may already have committed. Requeueing it takes `options.allowDuplicate` —
   * the operator saying the duplicate risk is theirs — and only then does the next sync send it.
   */
  requeue(clientId: string, options?: MemoryRequeueOptions): Promise<MemoryRequeueOutcome>;
  /**
   * The keys of the notes this queue still holds a delivery for — every entry that is not
   * `rejected`, an `uncertain` one included: its write has not been answered, so the local copy
   * is still the one no pull may overwrite.
   */
  heldKeys(kind?: "save" | "forget"): Promise<ReadonlySet<string>>;
  /**
   * What a pull may overwrite, read once under the outbox lock — the same lock every write and
   * removal runs under, so no entry can be between names while it reads.
   *
   * `keys` is `heldKeys()`'s answer. `unreadable` names the entry files that could not be read
   * as an entry, whether an I/O fault or content that is not one: their file name carries no
   * slug, so the note they hold is unknown and no page may be applied while one is there.
   */
  pullHolds(): Promise<MemoryPullHolds>;
}
