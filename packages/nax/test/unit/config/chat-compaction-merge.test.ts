/**
 * `chat.compaction` as an override layer over `execution.compaction` (chat-compaction-sync US-002):
 * config-load validation of the merged keep gap, and the resolved chat policy.
 */
import { describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { chatSessionCompaction, idleCompactAfterMs } from "@/chat";
import { DEFAULT_CONFIG, NaxConfigSchema } from "@/config";

const GAP_MESSAGE = "keepRecentPercent must be at least 20 points below compactAtPercent";

type Issue = { path: string; message: string };

/** A complete `execution` block whose compaction is the given partial settings. */
function exec(compaction: Record<string, unknown>) {
  return { ...DEFAULT_CONFIG.execution, compaction };
}

function issues(input: unknown): Issue[] | undefined {
  const parsed = NaxConfigSchema.safeParse(input);
  if (parsed.success) return undefined;
  return parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("chat.compaction parsing", () => {
  test("AC-1 keeps percent and a zero cap", () => {
    const parsed = NaxConfigSchema.parse({ chat: { compaction: { compactAtPercent: 80, compactAtTokens: 0 } } });
    expect(parsed.chat?.compaction?.compactAtPercent).toBe(80);
    expect(parsed.chat?.compaction?.compactAtTokens).toBe(0);
  });
  test("AC-2 empty block is only the idle delay", () => {
    expect(NaxConfigSchema.parse({ chat: { compaction: {} } }).chat?.compaction).toEqual({
      idleCompactAfterMinutes: 55,
    });
  });
  test("AC-3 compactAtPercent 49 fails at its path", () => {
    const found = issues({ chat: { compaction: { compactAtPercent: 49 } } });
    expect(found?.map((i) => i.path)).toContain("chat.compaction.compactAtPercent");
  });
  test("AC-4 compactAtTokens 5000 fails with the shared message", () => {
    const found = issues({ chat: { compaction: { compactAtTokens: 5000 } } });
    expect(found).toContainEqual({
      path: "chat.compaction.compactAtTokens",
      message: "compactAtTokens must be 0 (off) or at least 10000",
    });
  });
});

describe("chat.compaction merged keep gap", () => {
  test("AC-5 a cross-key invalid pair yields exactly one issue", () => {
    const found = issues({
      execution: exec({ compactAtPercent: 90, keepRecentPercent: 40 }),
      chat: { compaction: { compactAtPercent: 55 } },
    });
    expect(found).toEqual([{ path: "chat.compaction", message: GAP_MESSAGE }]);
  });
  test("AC-6 default execution with chat 80 succeeds", () => {
    expect(issues({ chat: { compaction: { compactAtPercent: 80 } } })).toBeUndefined();
  });
  test("AC-7 execution 40 with no chat key succeeds", () => {
    expect(issues({ execution: exec({ keepRecentPercent: 40 }) })).toBeUndefined();
  });
  test("AC-8 a range error adds no keep-gap issue", () => {
    const found = issues({ chat: { compaction: { compactAtPercent: 49 } } }) ?? [];
    expect(found.map((i) => i.path)).toEqual(["chat.compaction.compactAtPercent"]);
  });
  test("AC-9 an execution-only gap break adds no chat issue", () => {
    const found = issues({
      execution: exec({ compactAtPercent: 50, keepRecentPercent: 40 }),
      chat: { compaction: { idleCompactAfterMinutes: 30 } },
    });
    expect((found ?? []).map((i) => i.path)).not.toContain("chat.compaction");
  });
});

describe("chat.compaction field ranges match execution", () => {
  const cases: [string, unknown][] = [
    ["compactAtPercent", 49],
    ["compactAtPercent", 100],
    ["compactAtPercent", 90.5],
    ["keepRecentPercent", 4],
    ["keepRecentPercent", 80],
    ["keepRecentPercent", 30.5],
    ["compactAtTokens", -1],
    ["compactAtTokens", 5000],
    ["compactAtTokens", 10000.5],
  ];
  test.each(cases)("AC-21 %s = %p", (field, value) => {
    const execOnly = field === "keepRecentPercent" ? { compactAtPercent: 99, [field]: value } : { [field]: value };
    const found = issues({ execution: exec(execOnly) });
    const chat = issues({
      execution: exec(field === "keepRecentPercent" ? { compactAtPercent: 99 } : {}),
      chat: { compaction: { [field]: value } },
    });
    const execMessage = found?.find((i) => i.path === `execution.compaction.${field}`)?.message;
    const chatMessage = chat?.find((i) => i.path === `chat.compaction.${field}`)?.message;
    expect(execMessage).toBeDefined();
    expect(chatMessage).toBe(execMessage);
  });
});

describe("chatSessionCompaction", () => {
  test("AC-10 defaults, no cap", () => {
    const resolved = chatSessionCompaction(makeNaxConfig());
    expect(resolved).toEqual({ enabled: true, compactAtPercent: 90, keepRecentPercent: 30 });
    expect(resolved).not.toHaveProperty("compactAtTokens");
  });
  test("AC-11 inherits execution compactAtPercent", () => {
    const config = makeNaxConfig({ execution: { compaction: { compactAtPercent: 85 } } });
    expect(chatSessionCompaction(config).compactAtPercent).toBe(85);
  });
  test("AC-12 never inherits an execution cap", () => {
    const config = makeNaxConfig({ execution: { compaction: { compactAtTokens: 150_000 } } });
    expect(chatSessionCompaction(config)).not.toHaveProperty("compactAtTokens");
  });
  test("AC-13 inherits execution disabled", () => {
    const config = makeNaxConfig({ execution: { compaction: { enabled: false } } });
    expect(chatSessionCompaction(config).enabled).toBe(false);
  });
  test("AC-14 chat enabled overrides execution disabled", () => {
    const config = makeNaxConfig({
      execution: { compaction: { enabled: false } },
      chat: { compaction: { enabled: true } },
    });
    expect(chatSessionCompaction(config).enabled).toBe(true);
  });
});

describe("idleCompactAfterMs", () => {
  test("AC-15 chat disabled gives 0 even with a delay", () => {
    const config = makeNaxConfig({ chat: { compaction: { enabled: false, idleCompactAfterMinutes: 30 } } });
    expect(idleCompactAfterMs(config)).toBe(0);
  });
  test("AC-16 execution disabled gives 0", () => {
    expect(idleCompactAfterMs(makeNaxConfig({ execution: { compaction: { enabled: false } } }))).toBe(0);
  });
  test("AC-17 30 minutes is 1800000 ms", () => {
    expect(idleCompactAfterMs(makeNaxConfig({ chat: { compaction: { idleCompactAfterMinutes: 30 } } }))).toBe(
      1_800_000,
    );
  });
});
