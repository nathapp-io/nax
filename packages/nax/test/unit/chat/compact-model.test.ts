/**
 * US-002 — one shared parser for a compaction model override.
 *
 * The chat (a session model and a named model) and `nax memory compact --model` both hand their
 * string to `compactModelOf`, so the three accepted spellings live in one place: an `acp:` brain,
 * a provider-qualified native id, and a tier. What is pinned here is which spelling wins, that the
 * effort suffix never survives (a compaction is one one-shot plan call), and the two refusals —
 * a blank string and a malformed `acp:` one.
 */
import { describe, expect, test } from "bun:test";
import { compactModelOf } from "@/chat";
import { parseChatAcpModel } from "@/chat/acp/acp-model";
import { NaxError } from "@/errors";

/** What `fn` throws, or `undefined` when it throws nothing. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** The `NaxError` a call throws, asserting it is one before returning it. */
function naxErrorFrom(fn: () => unknown): NaxError {
  const err = thrownBy(fn);
  expect(err).toBeInstanceOf(NaxError);
  if (!(err instanceof NaxError)) throw err;
  return err;
}

describe("compactModelOf — the ACP spelling", () => {
  test("AC-1: an agent and a model become an agent-pinned selection", () => {
    expect(compactModelOf("acp:claude/opus")).toEqual({ agent: "claude", model: "opus" });
  });

  test("AC-2: an agent with no model resolves that agent's balanced tier", () => {
    expect(compactModelOf("acp:codex")).toEqual({ agent: "codex", tier: "balanced" });
  });

  test("AC-22 (US-003): an acp brain with no model is the explicit balanced tier selector", () => {
    expect(compactModelOf("acp:claude")).toEqual({ agent: "claude", tier: "balanced" });
  });

  test("AC-3: the effort suffix is dropped, and no effort key is left behind", () => {
    const parsed = compactModelOf("acp:claude/opus[high]");

    expect(parsed).toEqual({ agent: "claude", model: "opus" });
    expect(parsed).not.toHaveProperty("effort");
  });

  test("AC-4: an unknown ACP agent throws the error parseChatAcpModel throws", () => {
    const fromCompact = naxErrorFrom(() => compactModelOf("acp:nosuch/x"));
    const fromAcp = naxErrorFrom(() => parseChatAcpModel("acp:nosuch/x"));

    expect(fromCompact.code).toBe(fromAcp.code);
    expect(fromCompact.code).toBe("CHAT_ACP_MODEL_INVALID");
    expect(fromCompact.message).toBe(fromAcp.message);
  });
});

describe("compactModelOf — the native spellings", () => {
  test("AC-5: a provider-qualified id is a native model with its effort stripped", () => {
    expect(compactModelOf("openrouter/deepseek-v4[low]")).toEqual({
      agent: "native",
      model: "openrouter/deepseek-v4",
    });
  });

  test("a provider-qualified id with no effort is kept as written", () => {
    expect(compactModelOf("openrouter/deepseek-v4")).toEqual({
      agent: "native",
      model: "openrouter/deepseek-v4",
    });
  });

  test("AC-6: a tier with no slash is returned as the tier string", () => {
    expect(compactModelOf("powerful")).toBe("powerful");
  });

  test("a tier keeps its own shape and never becomes an object", () => {
    expect(compactModelOf("fast")).toBe("fast");
  });
});

describe("compactModelOf — the blank string", () => {
  test("AC-7: a whitespace-only string is refused with MEMORY_COMPACT_MODEL_INVALID", () => {
    const err = naxErrorFrom(() => compactModelOf("  "));

    expect(err.code).toBe("MEMORY_COMPACT_MODEL_INVALID");
  });

  test.each(["", "\t", "\n  "])("the empty-and-blank family is refused too: %p", (blank) => {
    const err = naxErrorFrom(() => compactModelOf(blank));

    expect(err.code).toBe("MEMORY_COMPACT_MODEL_INVALID");
    expect(err.message).toBe("model must be a non-empty string");
  });
});
