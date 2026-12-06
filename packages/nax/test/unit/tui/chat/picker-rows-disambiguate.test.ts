/**
 * US-003: the /resume and jobs picker rows name the time of day once a timestamp is a calendar
 * date, and every row whose label another drawn row shares ends with a short id, so two sessions
 * saved under one title can be told apart. The labels are compared only among the rows the model
 * returns — after the jobs picker's sorting and caps.
 */
import { describe, expect, test } from "bun:test";
import type { ChatSessionRow } from "@/chat";
import type { BackgroundTask } from "@/chat/background/task-types";
import type { ChatJob, ChatJobKind, ChatJobState } from "@/chat/jobs/job-types";
import { MAX_ENDED_JOB_PICKER_ROWS, type PickerModelInput, pickerModel } from "@/tui/chat/picker-model";
import { pickerTime, relativeTime } from "@/tui/chat/relative-time";

const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
/** The /resume and jobs pickers' separator before each detail segment. */
const SEGMENT = " · ";

function at(minutesAgo: number): string {
  return new Date(NOW_MS - minutesAgo * MIN_MS).toISOString();
}

function session(over: Partial<ChatSessionRow> & { sessionId: string }): ChatSessionRow {
  return { title: "a session", updatedAt: at(5), ...over };
}

function job(over: Partial<ChatJob> & { id: string }): ChatJob {
  const kind: ChatJobKind = over.kind ?? "run";
  const state: ChatJobState = "running";
  return {
    schemaVersion: 1,
    kind,
    target: "f1",
    argv: [],
    cwd: "/repo",
    pid: 1,
    startedAt: at(1),
    state,
    logPath: "/repo/log",
    sessionId: "s1",
    approvedAt: at(1),
    ...over,
  };
}

function task(over: Partial<BackgroundTask> & { id: string }): BackgroundTask {
  return {
    command: "bun dev",
    origin: "agent",
    startedAt: at(1),
    state: "running",
    logPath: "/repo/task.log",
    ...over,
  };
}

function model(extra: Partial<PickerModelInput> & { kind: PickerModelInput["kind"] }) {
  return pickerModel({ models: [], currentModel: "", currentMode: "guarded", nowMs: NOW_MS, ...extra });
}

function resumeModel(sessions: readonly ChatSessionRow[]) {
  return model({ kind: "resume", sessions });
}

/** The row a value names, so an assertion never depends on the picker's ordering. */
function detailOf(entries: ReturnType<typeof resumeModel>["entries"], value: string): string | undefined {
  return entries.find((entry) => entry.value === value)?.detail;
}

describe("pickerTime", () => {
  test("AC-1 is importable from the relative-time module", () => {
    expect(typeof pickerTime).toBe("function");
  });

  test("AC-2 appends the UTC time of day in the afternoon", () => {
    expect(pickerTime("2026-12-03T14:05:00.000Z", NOW_MS)).toBe("Dec 3 14:05");
  });

  test("AC-3 pads a single-digit hour and minute to two digits", () => {
    expect(pickerTime("2026-12-03T04:07:00.000Z", NOW_MS)).toBe("Dec 3 04:07");
  });

  test.each([
    ["5 min", 5 * MIN_MS, "5 min ago"],
    ["3 h", 3 * HOUR_MS, "3 h ago"],
    ["30 h", 30 * HOUR_MS, "yesterday"],
  ])("AC-4 reads exactly what relativeTime reads for a timestamp %s old", (_label, elapsedMs, expected) => {
    const iso = new Date(NOW_MS - elapsedMs).toISOString();
    expect(relativeTime(iso, NOW_MS)).toBe(expected);
    expect(pickerTime(iso, NOW_MS)).toBe(expected);
  });

  test("AC-5 a null and an unparsable timestamp have no picker time", () => {
    expect(pickerTime(null, NOW_MS)).toBe("");
    expect(pickerTime("not a date", NOW_MS)).toBe("");
    expect(pickerTime(undefined, NOW_MS)).toBe("");
  });
});

describe("pickerModel resume rows", () => {
  test("AC-6 two sessions under one title carry the same time of day and their own short ids", () => {
    const updatedAt = "2026-12-03T14:05:00.000Z";
    const entries = resumeModel([
      session({ sessionId: "11111111-aaaa", title: "fix the build", updatedAt }),
      session({ sessionId: "22222222-bbbb", title: "fix the build", updatedAt }),
    ]).entries;
    expect(entries.map((entry) => entry.label)).toEqual(["fix the build", "fix the build"]);
    expect(detailOf(entries, "11111111-aaaa")).toBe(`Dec 3 14:05${SEGMENT}11111111`);
    expect(detailOf(entries, "22222222-bbbb")).toBe(`Dec 3 14:05${SEGMENT}22222222`);
  });

  test("AC-7 differently titled sessions show a time of day and no id suffix", () => {
    const updatedAt = "2026-12-03T09:30:00.000Z";
    const entries = resumeModel([
      session({ sessionId: "11111111-aaaa", title: "alpha", updatedAt }),
      session({ sessionId: "22222222-bbbb", title: "beta", updatedAt }),
    ]).entries;
    for (const entry of entries) {
      expect(entry.detail).toBe("Dec 3 09:30");
      expect(entry.detail).not.toContain(SEGMENT);
    }
  });

  test("AC-8 a shared title with no timestamp makes the short id the whole detail", () => {
    const entries = resumeModel([
      session({ sessionId: "11111111-aaaa", title: "same", updatedAt: null }),
      session({ sessionId: "22222222-bbbb", title: "same", updatedAt: null }),
    ]).entries;
    expect(entries.map((entry) => entry.detail)).toEqual(["11111111", "22222222"]);
  });

  test("AC-9 untitled sessions keep their derived labels and so take no id suffix", () => {
    const updatedAt = "2026-12-03T14:05:00.000Z";
    const entries = resumeModel([
      session({ sessionId: "11111111-aaaa", title: null, updatedAt }),
      session({ sessionId: "22222222-bbbb", title: null, updatedAt }),
    ]).entries;
    expect(entries.map((entry) => entry.label)).toEqual(["untitled 11111111", "untitled 22222222"]);
    expect(entries.map((entry) => entry.detail)).toEqual(["Dec 3 14:05", "Dec 3 14:05"]);
  });

  test("a lone row with an empty detail still shows no id", () => {
    const entries = resumeModel([session({ sessionId: "11111111-aaaa", title: "only", updatedAt: null })]).entries;
    expect(entries[0]?.detail).toBeUndefined();
  });
});

describe("pickerModel jobs rows", () => {
  test("AC-10 two ended run jobs on one feature end with their own full ids", () => {
    const entries = model({
      kind: "jobs",
      jobs: [
        job({ id: "run-0000aaaa", target: "f1", state: "failed", startedAt: at(3) }),
        job({ id: "run-0000bbbb", target: "f1", state: "succeeded", startedAt: at(4) }),
      ],
    }).entries;
    expect(entries.map((entry) => entry.label)).toEqual(["run f1", "run f1"]);
    expect(detailOf(entries, "run-0000aaaa")).toBe(`failed${SEGMENT}3 min ago${SEGMENT}run-0000aaaa`);
    expect(detailOf(entries, "run-0000bbbb")).toBe(`succeeded${SEGMENT}4 min ago${SEGMENT}run-0000bbbb`);
  });

  test("AC-11 the id ends a detail that already carries progress and cost", () => {
    const entries = model({
      kind: "jobs",
      jobs: [
        job({ id: "run-0000aaaa", target: "f1", startedAt: at(3), progress: { passed: 3, total: 7 }, cost: 1.2 }),
        job({ id: "run-0000bbbb", target: "f1", startedAt: at(4) }),
      ],
    }).entries;
    expect(detailOf(entries, "run-0000aaaa")).toBe(`running${SEGMENT}3 min ago · 3/7 · $1.20${SEGMENT}run-0000aaaa`);
    expect(detailOf(entries, "run-0000bbbb")?.endsWith(`${SEGMENT}run-0000bbbb`)).toBe(true);
  });

  test("AC-12 rows whose targets differ keep their labels unique and take no id", () => {
    const entries = model({
      kind: "jobs",
      jobs: [job({ id: "run-0000aaaa", target: "f1" }), job({ id: "run-0000bbbb", target: "f2" })],
    }).entries;
    for (const entry of entries) {
      expect(entry.detail).toBe(`running${SEGMENT}1 min ago`);
      expect(entry.detail).not.toContain(entry.value);
    }
  });

  test("AC-13 two tasks running one command each end with their own full task id", () => {
    const entries = model({
      kind: "jobs",
      tasks: [
        task({ id: "bash-0000aaaa", command: "bun dev", startedAt: at(2) }),
        task({ id: "bash-0000bbbb", command: "bun dev", startedAt: at(3) }),
      ],
    }).entries;
    expect(entries.map((entry) => entry.label)).toEqual(["bash bun dev", "bash bun dev"]);
    expect(detailOf(entries, "bash-0000aaaa")).toBe(`running${SEGMENT}2 min ago${SEGMENT}bash-0000aaaa`);
    expect(detailOf(entries, "bash-0000bbbb")).toBe(`running${SEGMENT}3 min ago${SEGMENT}bash-0000bbbb`);
  });

  test("AC-14 a job started three days ago shows the time of day pickerTime names", () => {
    const startedAt = "2026-12-03T09:30:00.000Z";
    expect(pickerTime(startedAt, NOW_MS)).toBe("Dec 3 09:30");
    const entries = model({ kind: "jobs", jobs: [job({ id: "run-0000aaaa", startedAt })] }).entries;
    expect(entries[0]?.detail).toBe(`running${SEGMENT}${pickerTime(startedAt, NOW_MS)}`);
  });

  test("AC-15 a duplicate label left out by the ended-row cap adds no suffix", () => {
    const drawnShells = Array.from({ length: MAX_ENDED_JOB_PICKER_ROWS }, (_, index) =>
      task({
        id: `bash-0000${String(index).padStart(4, "0")}`,
        command: `shell ${index}`,
        state: "succeeded",
        startedAt: at(10 + index),
      }),
    );
    const result = model({
      kind: "jobs",
      jobs: [
        job({ id: "run-0000aaaa", target: "f1", startedAt: at(1) }),
        job({
          id: "run-0000bbbb",
          target: "f1",
          state: "succeeded",
          startedAt: at(60),
        }),
      ],
      tasks: drawnShells,
    });
    expect(result.entries).toHaveLength(MAX_ENDED_JOB_PICKER_ROWS + 1);
    expect(result.entries.map((entry) => entry.value)).not.toContain("run-0000bbbb");
    expect(result.note?.text).toBe(
      `1 running${SEGMENT}${MAX_ENDED_JOB_PICKER_ROWS + 1} ended${SEGMENT}1 older not shown`,
    );
    expect(detailOf(result.entries, "run-0000aaaa")).toBe(`running${SEGMENT}1 min ago`);
  });
});

describe("relativeTime after the picker gained a time of day", () => {
  test("AC-16 still names the calendar date alone", () => {
    expect(relativeTime("2026-12-03T14:05:00.000Z", NOW_MS)).toBe("Dec 3");
  });
});
