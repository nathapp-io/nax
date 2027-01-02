import { describe, expect, spyOn, test } from "bun:test";
import {
  abortableSleep,
  canAttemptTurnRetry,
  isRetryableTransportFault,
  NaxError,
  retryTransportFault,
  turnRetryDelayMs,
} from "@nathapp/nax-agent/internal";
import { realSleep } from "#src/native/session/turn-retry";

/** Mirrors the fixture ProtocolStreamError used in turn-loop-compaction.test.ts. */
class ProtocolStreamError extends Error {
  constructor(readonly protocolError: { kind: string; message: string; retryAfter?: number; shouldRetry?: false }) {
    super(protocolError.message);
    this.name = "ProtocolStreamError";
  }
}

const config = { maxAttempts: 3, baseDelayMs: 1000 };

describe("isRetryableTransportFault", () => {
  test("accepts transport and overloaded", () => {
    expect(isRetryableTransportFault(new ProtocolStreamError({ kind: "transport", message: "x" }))).toBe(true);
    expect(isRetryableTransportFault(new ProtocolStreamError({ kind: "overloaded", message: "x" }))).toBe(true);
  });

  test("rejects auth, bad-request and context-overflow", () => {
    for (const kind of ["auth", "bad-request", "context-overflow"]) {
      expect(isRetryableTransportFault(new ProtocolStreamError({ kind, message: "x" }))).toBe(false);
    }
  });

  test("accepts rate-limit -- the provider's own delay is honoured here", () => {
    expect(isRetryableTransportFault(new ProtocolStreamError({ kind: "rate-limit", message: "x" }))).toBe(true);
  });

  test("rejects a plain error with no protocolError", () => {
    expect(isRetryableTransportFault(new Error("plain"))).toBe(false);
  });

  test("rejects non-object throws", () => {
    expect(isRetryableTransportFault("boom")).toBe(false);
    expect(isRetryableTransportFault(undefined)).toBe(false);
  });

  // US-005 AC10: a credential-store throw arrives as a status-less throw, which
  // nax-ai files as kind "transport". Retrying it re-runs the failing helper
  // instead of failing the request as an authentication fault.
  test("US-005 AC10: rejects a transport fault whose cause chain holds CREDENTIAL_HELPER_INVALID", () => {
    const fault = {
      protocolError: {
        kind: "transport",
        message: "x",
        cause: new Error("models error", {
          cause: new NaxError("[credentials] malformed helper reply", "CREDENTIAL_HELPER_INVALID", {
            stage: "credentials",
          }),
        }),
      },
    };
    expect(isRetryableTransportFault(fault)).toBe(false);
  });

  test("US-005 AC11: accepts a transport fault with no credential fault in its cause chain", () => {
    expect(isRetryableTransportFault(new ProtocolStreamError({ kind: "transport", message: "x" }))).toBe(true);
  });

  test("US-005 AC11: stays retryable when the cause chain holds a non-credential NaxError", () => {
    const fault = {
      protocolError: {
        kind: "transport",
        message: "x",
        cause: new NaxError("agent missing", "AGENT_NOT_FOUND", { stage: "registry" }),
      },
    };
    expect(isRetryableTransportFault(fault)).toBe(true);
  });
});

describe("canAttemptTurnRetry", () => {
  test("allows attempts up to maxAttempts - 1 retries", () => {
    expect(canAttemptTurnRetry(0, config)).toBe(true);
    expect(canAttemptTurnRetry(1, config)).toBe(true);
    expect(canAttemptTurnRetry(2, config)).toBe(false);
  });
});

describe("turnRetryDelayMs", () => {
  test("honours the provider's retryAfter (seconds) over backoff", () => {
    const err = new ProtocolStreamError({ kind: "overloaded", message: "x", retryAfter: 7 });
    expect(turnRetryDelayMs(err, 0, config, () => 0.999)).toBe(7000);
  });

  test("falls back to equal-jitter exponential backoff when retryAfter is absent", () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "x" });
    // ceiling = baseDelayMs * 2^retryIndex, half of it fixed and half jittered,
    // so the delay is never below ceiling/2. random is injected for determinism.
    expect(turnRetryDelayMs(err, 0, config, () => 0.5)).toBe(750);
    expect(turnRetryDelayMs(err, 1, config, () => 0.5)).toBe(1500);
    expect(turnRetryDelayMs(err, 0, config, () => 1)).toBe(1000);
  });

  test("never returns a zero delay, so a just-stalled provider is not hit instantly", () => {
    const err = new ProtocolStreamError({ kind: "overloaded", message: "x" });
    expect(turnRetryDelayMs(err, 0, config, () => 0)).toBe(500);
  });

  test("clamps the backoff to the turn's remaining budget", () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "x" });
    expect(turnRetryDelayMs(err, 1, config, () => 1, 300)).toBe(300);
  });

  test("clamps the provider's retryAfter to the turn's remaining budget; leaves the delay alone when the turn is unbounded", () => {
    const err = new ProtocolStreamError({ kind: "overloaded", message: "x", retryAfter: 600 });
    expect(turnRetryDelayMs(err, 0, config, () => 0.5, 30_000)).toBe(30_000);
    expect(turnRetryDelayMs(err, 0, config, () => 0.5, undefined)).toBe(600_000);
  });
});

describe("abortableSleep", () => {
  test("resolves via the injected sleep when no signal is given", async () => {
    let sleptMs: number | undefined;
    await abortableSleep(250, async (ms, receivedSignal) => {
      expect(receivedSignal).toBeUndefined();
      sleptMs = ms;
    });
    expect(sleptMs).toBe(250);
  });

  test("rejects immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let slept = false;
    await expect(
      abortableSleep(
        100,
        async () => {
          slept = true;
        },
        controller.signal,
      ),
    ).rejects.toBeDefined();
    expect(slept).toBe(false);
  });

  test("rejects if the signal fires while sleeping", async () => {
    const controller = new AbortController();
    const pending = abortableSleep(
      100,
      () => new Promise(() => {}), // never resolves on its own
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toBeDefined();
  });
});

describe("realSleep cancellation", () => {
  test("AC-2: rejects promptly on abort with the abort reason", async () => {
    const controller = new AbortController();
    const pending = realSleep(10_000, controller.signal);
    const reason = new Error("cancel backoff");
    controller.abort(reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        pending.then(
          () => "resolved",
          (error: unknown) => error,
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("still sleeping"), 100);
        }),
      ]);
      expect(outcome).toBe(reason);
    } finally {
      clearTimeout(timer);
    }
  });

  test("AC-3: clears the backoff timer on abort", async () => {
    const clear = spyOn(globalThis, "clearTimeout");
    const controller = new AbortController();
    try {
      const pending = realSleep(10_000, controller.signal);
      controller.abort();
      void pending.catch(() => undefined);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(clear.mock.calls[0]?.[0]).toBeDefined();
    } finally {
      clear.mockRestore();
    }
  });
});

describe("retryTransportFault", () => {
  const noopSleep = async () => {};

  test("retries a transport error once and returns the successful result", async () => {
    const first = new ProtocolStreamError({ kind: "transport", message: "stall" });
    let attempts = 0;
    const delays: number[] = [];
    const signal = new AbortController().signal;

    const result = await retryTransportFault(first, {
      signal,
      attempt: async () => {
        attempts += 1;
        return "ok";
      },
      config,
      sleep: async (ms, receivedSignal) => {
        expect(receivedSignal).toBe(signal); // AC-1
        delays.push(ms);
      },
      random: () => 0,
    });

    expect(result).toBe("ok");
    expect(attempts).toBe(1);
    // random() === 0 lands on the equal-jitter floor (ceiling / 2), never zero.
    expect(delays).toEqual([500]);
  });

  test("retries an overloaded error", async () => {
    const first = new ProtocolStreamError({ kind: "overloaded", message: "503" });
    const result = await retryTransportFault(first, {
      attempt: async () => "recovered",
      config,
      sleep: noopSleep,
      random: () => 0,
    });
    expect(result).toBe("recovered");
  });

  // torii marks a 429 too, when a later account took the request and said nothing.
  test.each(["transport", "rate-limit"])("sends a %s fault that may be billed once more, not twice", async (kind) => {
    const marked = () => new ProtocolStreamError({ kind, message: "no answer", shouldRetry: false });
    const last = marked();
    let attempts = 0;
    await expect(
      retryTransportFault(marked(), {
        attempt: async () => {
          attempts += 1;
          throw last;
        },
        config,
        sleep: noopSleep,
      }),
    ).rejects.toBe(last);
    expect(attempts).toBe(1);
  });

  test("an earlier plain fault does not use up the one resend of a marked one", async () => {
    const marked = new ProtocolStreamError({ kind: "transport", message: "502", shouldRetry: false });
    let attempts = 0;
    const result = await retryTransportFault(new ProtocolStreamError({ kind: "overloaded", message: "503" }), {
      attempt: async () => {
        attempts += 1;
        if (attempts === 1) throw marked;
        return "ok";
      },
      config,
      sleep: noopSleep,
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });

  test("does not retry auth or bad-request", async () => {
    for (const kind of ["auth", "bad-request"]) {
      const err = new ProtocolStreamError({ kind, message: "no" });
      let attempted = false;
      await expect(
        retryTransportFault(err, {
          attempt: async () => {
            attempted = true;
            return "never";
          },
          config,
          sleep: noopSleep,
        }),
      ).rejects.toBe(err);
      expect(attempted).toBe(false);
    }
  });

  test("leaves context-overflow alone (its own dedicated path in turn-loop.ts)", async () => {
    const err = new ProtocolStreamError({ kind: "context-overflow", message: "too long" });
    let attempted = false;
    await expect(
      retryTransportFault(err, {
        attempt: async () => {
          attempted = true;
          return "never";
        },
        config,
        sleep: noopSleep,
      }),
    ).rejects.toBe(err);
    expect(attempted).toBe(false);
  });

  test("rethrows the original error unchanged once retries are exhausted", async () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "still down" });
    let attempts = 0;

    await expect(
      retryTransportFault(err, {
        attempt: async () => {
          attempts += 1;
          throw err;
        },
        config: { maxAttempts: 2, baseDelayMs: 10 },
        sleep: noopSleep,
        random: () => 0,
      }),
    ).rejects.toBe(err);
    // maxAttempts: 2 = one retry beyond the triggering failure.
    expect(attempts).toBe(1);
  });

  test("never retries once the deadline has expired", async () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "stall" });
    let attempted = false;
    await expect(
      retryTransportFault(err, {
        attempt: async () => {
          attempted = true;
          return "never";
        },
        config,
        deadline: { expired: () => true, remainingMs: () => 0 },
        sleep: noopSleep,
      }),
    ).rejects.toBe(err);
    expect(attempted).toBe(false);
  });

  test("never retries once the signal is aborted", async () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "stall" });
    const controller = new AbortController();
    controller.abort();
    let attempted = false;
    await expect(
      retryTransportFault(err, {
        attempt: async () => {
          attempted = true;
          return "never";
        },
        config,
        signal: controller.signal,
        sleep: noopSleep,
      }),
    ).rejects.toBe(err);
    expect(attempted).toBe(false);
  });

  test("honours retryAfter for the sleep duration", async () => {
    const err = new ProtocolStreamError({ kind: "overloaded", message: "429-ish", retryAfter: 3 });
    const delays: number[] = [];
    await retryTransportFault(err, {
      attempt: async () => "ok",
      config,
      sleep: async (ms, receivedSignal) => {
        expect(receivedSignal).toBeUndefined();
        delays.push(ms);
      },
    });
    expect(delays).toEqual([3000]);
  });

  test("refuses to retry when the provider's retryAfter exceeds the remaining budget", async () => {
    const err = new ProtocolStreamError({ kind: "overloaded", message: "x", retryAfter: 600 });
    let attempted = false;
    const slept: number[] = [];
    await expect(
      retryTransportFault(err, {
        attempt: async () => {
          attempted = true;
          return "ok";
        },
        config,
        deadline: { expired: () => false, remainingMs: () => 5_000 },
        sleep: async (ms, receivedSignal) => {
          expect(receivedSignal).toBeUndefined();
          slept.push(ms);
        },
      }),
    ).rejects.toBe(err);
    expect(attempted).toBe(false);
    expect(slept).toEqual([]);
  });

  test("fires onRetry once per retry with the retry number, delay and fault", async () => {
    const err = new ProtocolStreamError({ kind: "transport", message: "stall" });
    const beats: Array<{ retryNumber: number; delayMs: number }> = [];
    await retryTransportFault(err, {
      attempt: async () => "ok",
      config,
      sleep: async () => {},
      random: () => 0,
      onRetry: (retryNumber, delayMs) => {
        beats.push({ retryNumber, delayMs });
      },
    });
    expect(beats).toEqual([{ retryNumber: 1, delayMs: 500 }]);
  });
});

describe("retryTransportFault budget refusal", () => {
  const rateLimit = (retryAfter: number) => new ProtocolStreamError({ kind: "rate-limit", message: "429", retryAfter });

  test("waits the provider's retryAfter and re-issues when budget allows", async () => {
    const slept: number[] = [];
    let attempts = 0;
    const result = await retryTransportFault(rateLimit(30), {
      attempt: () => {
        attempts += 1;
        return Promise.resolve("ok");
      },
      config: { maxAttempts: 3, baseDelayMs: 1000 },
      deadline: { expired: () => false, remainingMs: () => 300_000 },
      sleep: (ms, receivedSignal) => {
        expect(receivedSignal).toBeUndefined();
        slept.push(ms);
        return Promise.resolve();
      },
    });

    expect(result).toBe("ok");
    expect(attempts).toBe(1);
    expect(slept).toEqual([30_000]);
  });

  test("refuses to retry when the provider's delay exceeds the remaining budget", async () => {
    const err = rateLimit(30);
    let attempts = 0;
    const slept: number[] = [];

    await expect(
      retryTransportFault(err, {
        attempt: () => {
          attempts += 1;
          return Promise.resolve("ok");
        },
        config: { maxAttempts: 3, baseDelayMs: 1000 },
        deadline: { expired: () => false, remainingMs: () => 10_000 },
        sleep: (ms, receivedSignal) => {
          expect(receivedSignal).toBeUndefined();
          slept.push(ms);
          return Promise.resolve();
        },
      }),
    ).rejects.toBe(err);

    expect(attempts).toBe(0);
    expect(slept).toEqual([]);
  });

  test("an unbounded turn waits the full retryAfter", async () => {
    const slept: number[] = [];
    await retryTransportFault(rateLimit(45), {
      attempt: () => Promise.resolve("ok"),
      config: { maxAttempts: 3, baseDelayMs: 1000 },
      deadline: { expired: () => false, remainingMs: () => undefined },
      sleep: (ms, receivedSignal) => {
        expect(receivedSignal).toBeUndefined();
        slept.push(ms);
        return Promise.resolve();
      },
    });
    expect(slept).toEqual([45_000]);
  });

  test("an overloaded fault with no retryAfter still uses jittered backoff", async () => {
    const slept: number[] = [];
    await retryTransportFault(new ProtocolStreamError({ kind: "overloaded", message: "503" }), {
      attempt: () => Promise.resolve("ok"),
      config: { maxAttempts: 3, baseDelayMs: 1000 },
      deadline: { expired: () => false, remainingMs: () => 300_000 },
      random: () => 0,
      sleep: (ms, receivedSignal) => {
        expect(receivedSignal).toBeUndefined();
        slept.push(ms);
        return Promise.resolve();
      },
    });
    expect(slept).toEqual([500]);
  });
});
