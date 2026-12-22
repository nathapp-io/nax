/**
 * Settle with `work`, or with `onAbort()` the moment `signal` aborts.
 *
 * Two callers race work against the turn's abort and must agree on what the
 * loser does, so the race lives here rather than twice:
 * - the session interaction handler, which races a coding tool's or embedder
 *   tool's run (the tool batch awaits interaction handlers with no abort race
 *   of its own, so a tool that ignores its signal would otherwise hang the
 *   turn and `close()`, which awaits the turn);
 * - the native `ask_human` branch (US-001), which races a question's pending
 *   answer so a cancelled turn never waits on a person who will not answer.
 *
 * In both cases the abandoned work's late settlement is ignored, and the
 * listener is removed on every path so a long-lived signal does not keep it.
 * A signal that is ALREADY aborted never fires an abort event: the caller
 * checks `signal.aborted` itself before calling.
 */
export async function raceAbort<T>(work: Promise<T>, signal: AbortSignal, onAbort: () => T): Promise<T> {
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
