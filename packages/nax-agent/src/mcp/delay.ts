/** A delay a signal can cut short (rejects on abort). Copied from nax's `src/utils/bun-deps.ts`. */
export function cancellableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("delay aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("delay aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
