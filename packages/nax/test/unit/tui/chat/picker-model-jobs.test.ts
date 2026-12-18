/**
 * US-004: the jobs picker's rows, title and notes. Rows merge the chat jobs and the background
 * tasks, running first, newest first, capped; none is current and typing does not filter.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { BackgroundTask } from "@/chat/background/task-types";
import type { ChatJob, ChatJobKind, ChatJobState } from "@/chat/jobs/job-types";
import { pickerLayout } from "@/tui/chat/Picker";
import {
  _pickerDeps,
  MAX_ENDED_JOB_PICKER_ROWS,
  MAX_JOB_PICKER_ROWS,
  type PickerModelInput,
  pickerModel,
} from "@/tui/chat/picker-model";
import { relativeTime } from "@/tui/chat/relative-time";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";

const NOW_MS = Date.parse("2026-05-01T12:00:00.000Z");
const MIN_MS = 60_000;

function at(minutesAgo: number): string {
  return new Date(NOW_MS - minutesAgo * MIN_MS).toISOString();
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

function jobsModel(extra: Partial<PickerModelInput> = {}) {
  return pickerModel({
    kind: "jobs",
    models: [],
    currentModel: "",
    currentMode: "guarded",
    nowMs: NOW_MS,
    jobs: [],
    tasks: [],
    ...extra,
  });
}

/** `count` running jobs started one minute apart, the first the newest (US-008). */
function runningJobs(count: number): ChatJob[] {
  return Array.from({ length: count }, (_, i) =>
    job({ id: `run-${i.toString(16).padStart(8, "0")}`, startedAt: at(i + 1) }),
  );
}

/** `count` ended jobs started one minute apart, the first the newest (US-008). */
function endedJobs(count: number): ChatJob[] {
  return Array.from({ length: count }, (_, i) =>
    job({ id: `end-${i.toString(16).padStart(8, "0")}`, state: "succeeded", startedAt: at(i + 1) }),
  );
}

describe("pickerModel jobs kind", () => {
  const originalNow = _pickerDeps.now;
  afterEach(() => {
    _pickerDeps.now = originalNow;
  });

  test("AC-1 titles the picker Jobs and tasks · enter output · ctrl+x stop", () => {
    expect(jobsModel().title).toBe("Jobs and tasks · enter output · ctrl+x stop");
    expect(jobsModel().kind).toBe("jobs");
  });

  test("AC-2 returns no entries for empty jobs and tasks", () => {
    expect(jobsModel().entries).toEqual([]);
  });

  test("AC-3 notes no jobs or tasks (muted) when empty", () => {
    expect(jobsModel().note).toEqual({ text: "no jobs or tasks", tone: "muted" });
  });

  test("AC-4 shows the supplied warning as a warning note over an empty list", () => {
    const model = jobsModel({ warning: "job is not owned by this chat" });
    expect(model.note).toEqual({ text: "job is not owned by this chat", tone: "warning" });
  });

  test("a warning also shows over a non-empty list, and rows carry no note otherwise", () => {
    const jobs = [job({ id: "run-0000aaaa" })];
    expect(jobsModel({ jobs, warning: "w" }).note).toEqual({ text: "w", tone: "warning" });
    expect(jobsModel({ jobs }).note).toBeUndefined();
  });

  test("absent jobs and tasks inputs are treated as empty", () => {
    const model = pickerModel({ kind: "jobs", models: [], currentModel: "", currentMode: "guarded" });
    expect(model.entries).toEqual([]);
    expect(model.note).toEqual({ text: "no jobs or tasks", tone: "muted" });
  });

  test("AC-5 a running task becomes a bash row", () => {
    const tasks = [task({ id: "bash-1a2b3c4d", command: "bun run test" })];
    const [entry] = jobsModel({ tasks }).entries;
    expect(entry?.value).toBe("bash-1a2b3c4d");
    expect(entry?.label).toBe("bash bun run test");
    expect(entry?.detail?.startsWith("running · ")).toBe(true);
  });

  test("a multi-line task command is shown on one row", () => {
    const [entry] = jobsModel({ tasks: [task({ id: "bash-0000aaaa", command: "echo a\necho b" })] }).entries;
    expect(entry?.label).not.toContain("\n");
  });

  test("AC-6 a run job's label is its kind and target", () => {
    const jobs = [job({ id: "run-0000aaaa", target: "f1", progress: { passed: 3, total: 7 }, cost: 1.2 })];
    const [entry] = jobsModel({ jobs }).entries;
    expect(entry?.value).toBe("run-0000aaaa");
    expect(entry?.label).toBe("run f1");
  });

  test("AC-7 progress and cost end the detail, each with its leading separator", () => {
    const jobs = [job({ id: "run-0000aaaa", target: "f1", progress: { passed: 3, total: 7 }, cost: 1.2 })];
    const [entry] = jobsModel({ jobs }).entries;
    expect(entry?.detail?.endsWith(" · 3/7 · $1.20")).toBe(true);
    expect(entry?.detail).toBe(`running · ${relativeTime(jobs[0]?.startedAt, NOW_MS)} · 3/7 · $1.20`);
  });

  test("a job without progress or cost has neither segment", () => {
    const [entry] = jobsModel({ jobs: [job({ id: "run-0000aaaa", state: "failed" })] }).entries;
    expect(entry?.detail).toBe(`failed · ${relativeTime(at(1), NOW_MS)}`);
  });

  test("a zero cost still ends the detail with the dollar amount", () => {
    const [entry] = jobsModel({ jobs: [job({ id: "run-0000aaaa", cost: 0 })] }).entries;
    expect(entry?.detail?.endsWith(" · $0.00")).toBe(true);
  });

  test.each(["bot_review", "bot_fix"] as const)("AC-8 a %s job's target is prefixed with #", (kind) => {
    const [entry] = jobsModel({ jobs: [job({ id: `${kind}-0000aaaa`, kind, target: "42" })] }).entries;
    expect(entry?.label).toBe(`${kind} #42`);
  });

  test("AC-9 the detail's time part is relativeTime(startedAt, nowMs)", () => {
    const startedAt = at(125);
    const [entry] = jobsModel({ jobs: [job({ id: "plan-0000aaaa", kind: "plan", startedAt })] }).entries;
    expect(relativeTime(startedAt, NOW_MS)).toBe("2 h ago");
    expect(entry?.detail).toBe("running · 2 h ago");
  });

  test("the detail omits the time part and its separator when relativeTime is empty", () => {
    const [entry] = jobsModel({
      jobs: [job({ id: "run-0000aaaa", startedAt: "not a date", progress: { passed: 1, total: 2 } })],
    }).entries;
    expect(entry?.detail).toBe("running · 1/2");
    const [bare] = jobsModel({ tasks: [task({ id: "bash-0000aaaa", startedAt: "not a date" })] }).entries;
    expect(bare?.detail).toBe("running");
  });

  test("AC-9 reads the clock from _pickerDeps.now when nowMs is absent", () => {
    _pickerDeps.now = () => NOW_MS;
    const model = pickerModel({
      kind: "jobs",
      models: [],
      currentModel: "",
      currentMode: "guarded",
      tasks: [task({ id: "bash-0000aaaa", startedAt: at(5) })],
    });
    expect(model.entries[0]?.detail).toBe("running · 5 min ago");
  });

  test("AC-10 a running task started earlier than an ended job is listed first", () => {
    const jobs = [job({ id: "run-0000aaaa", state: "succeeded", startedAt: at(1) })];
    const tasks = [task({ id: "bash-0000aaaa", startedAt: at(500) })];
    expect(jobsModel({ jobs, tasks }).entries.map((e) => e.value)).toEqual(["bash-0000aaaa", "run-0000aaaa"]);
  });

  test("AC-11 each group orders jobs and tasks together, newest startedAt first", () => {
    const jobs = [
      job({ id: "run-0000aaa1", startedAt: at(30) }),
      job({ id: "run-0000aaa2", startedAt: at(10), state: "failed" }),
      job({ id: "run-0000aaa3", startedAt: at(50), state: "cancelled" }),
    ];
    const tasks = [
      task({ id: "bash-0000bbb1", startedAt: at(20) }),
      task({ id: "bash-0000bbb2", startedAt: at(40), state: "stopped" }),
      task({ id: "bash-0000bbb3", startedAt: at(5), state: "succeeded" }),
    ];
    expect(jobsModel({ jobs, tasks }).entries.map((e) => e.value)).toEqual([
      "bash-0000bbb1",
      "run-0000aaa1",
      "bash-0000bbb3",
      "run-0000aaa2",
      "bash-0000bbb2",
      "run-0000aaa3",
    ]);
  });

  test("AC-12 equal startedAt orders by value ascending", () => {
    const startedAt = at(3);
    const jobs = [job({ id: "run-0000cccc", startedAt }), job({ id: "run-0000aaaa", startedAt })];
    const tasks = [task({ id: "bash-0000bbbb", startedAt })];
    expect(jobsModel({ jobs, tasks }).entries.map((e) => e.value)).toEqual([
      "bash-0000bbbb",
      "run-0000aaaa",
      "run-0000cccc",
    ]);
  });

  test("AC-13 AC-1 offers 20 distinct active choices for 20 running records", () => {
    const entries = jobsModel({ jobs: runningJobs(20) }).entries;
    expect(MAX_JOB_PICKER_ROWS).toBe(20);
    expect(entries).toHaveLength(20);
    expect(new Set(entries.map((entry) => entry.value)).size).toBe(20);
    expect(entries.every((entry) => entry.detail?.startsWith("running") === true)).toBe(true);
  });

  test("AC-14 marks no row current", () => {
    const jobs = [job({ id: "run-0000aaaa" })];
    const tasks = [task({ id: "bash-0000aaaa" })];
    const entries = jobsModel({ jobs, tasks }).entries;
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.current).not.toBe(true);
  });

  test("#2817 keeps every running row but only the newest ended rows, counting the rest", () => {
    const running = [task({ id: "bash-0000000a", startedAt: at(50) })];
    const ended = Array.from({ length: 8 }, (_, i) =>
      job({ id: `run-${i.toString(16).padStart(8, "0")}`, state: "succeeded", startedAt: at(i + 1) }),
    );
    const model = jobsModel({ jobs: ended, tasks: running });
    expect(MAX_ENDED_JOB_PICKER_ROWS).toBe(5);
    expect(model.entries.map((e) => e.value)).toEqual([
      "bash-0000000a",
      "run-00000000",
      "run-00000001",
      "run-00000002",
      "run-00000003",
      "run-00000004",
    ]);
    expect(model.note).toEqual({ text: "1 running · 8 ended · 3 older not shown", tone: "muted" });
  });

  test("#2817 counts running and ended rows once something has ended", () => {
    const jobs = [job({ id: "run-0000aaaa" }), job({ id: "run-0000bbbb", state: "failed" })];
    const tasks = [task({ id: "bash-0000aaaa", state: "succeeded" })];
    expect(jobsModel({ jobs, tasks }).note).toEqual({ text: "1 running · 2 ended", tone: "muted" });
    expect(jobsModel({ jobs: [job({ id: "run-0000aaaa" })] }).note).toBeUndefined();
  });

  test("#2817 a warning still outranks the count note", () => {
    const jobs = [job({ id: "run-0000bbbb", state: "failed" })];
    expect(jobsModel({ jobs, warning: "nope" }).note).toEqual({ text: "nope", tone: "warning" });
  });

  test("typing does not filter the rows", () => {
    const jobs = [job({ id: "run-0000aaaa" })];
    expect(jobsModel({ jobs, query: "zzz" }).entries).toHaveLength(1);
  });
});

describe("US-008 keeping every running job reachable", () => {
  test("AC-4 retains all 21 running rows and counts them in the note", () => {
    const model = jobsModel({ jobs: runningJobs(21) });
    expect(model.entries).toHaveLength(21);
    expect(model.entries.map((entry) => entry.value)).toEqual(runningJobs(21).map((row) => row.id));
    expect(model.note).toEqual({ text: "21 running", tone: "muted" });
  });

  test("AC-5 AC-6 for 19 running and four ended includes only the newest ended row", () => {
    const model = jobsModel({ jobs: [...runningJobs(19), ...endedJobs(4)] });
    // The historical budget of 20 rows leaves exactly one row for the ended ones.
    expect(MAX_JOB_PICKER_ROWS).toBe(20);
    expect(model.entries).toHaveLength(20);
    expect(model.entries.map((entry) => entry.value)).toEqual([
      ...runningJobs(19).map((row) => row.id),
      "end-00000000",
    ]);
    expect(model.note).toEqual({ text: "19 running · 4 ended · 3 older not shown", tone: "muted" });
  });

  test("AC-7 discloses two hidden ended rows when 21 are running", () => {
    const model = jobsModel({ jobs: [...runningJobs(21), ...endedJobs(2)] });
    expect(model.entries).toHaveLength(21);
    expect(model.entries.map((entry) => entry.value)).toEqual(runningJobs(21).map((row) => row.id));
    expect(model.note).toEqual({ text: "21 running · 2 ended · 2 older not shown", tone: "muted" });
  });

  test("AC-8 counts every ended row beyond the newest five when nothing is running", () => {
    const model = jobsModel({ jobs: endedJobs(8) });
    expect(MAX_ENDED_JOB_PICKER_ROWS).toBe(5);
    expect(model.entries).toHaveLength(MAX_ENDED_JOB_PICKER_ROWS);
    expect(model.entries.map((entry) => entry.value)).toEqual(endedJobs(5).map((row) => row.id));
    expect(model.note).toEqual({ text: "0 running · 8 ended · 3 older not shown", tone: "muted" });
  });

  test("AC-9 equal start times across running jobs and tasks retain ascending ID order", () => {
    const startedAt = at(3);
    const ids = Array.from({ length: 21 }, (_, i) => `row-${String.fromCharCode(97 + i)}`);
    const jobs = ids.filter((_, i) => i % 2 === 0).map((id) => job({ id, startedAt }));
    const tasks = ids.filter((_, i) => i % 2 === 1).map((id) => task({ id, startedAt }));
    expect(jobsModel({ jobs, tasks }).entries.map((entry) => entry.value)).toEqual(ids);
  });

  test("AC-10 a registry warning outranks the running count", () => {
    const jobs = runningJobs(21);
    // The same list without a warning counts its rows, so the warning has a count to outrank.
    expect(jobsModel({ jobs }).note).toEqual({ text: "21 running", tone: "muted" });
    expect(jobsModel({ jobs, warning: "job is not owned by this chat" }).note).toEqual({
      text: "job is not owned by this chat",
      tone: "warning",
    });
  });

  test("AC-12 a lone running job with no ended row keeps no count note", () => {
    expect(jobsModel({ jobs: runningJobs(1) }).note).toBeUndefined();
  });
});

describe("pickerModel existing kinds with jobs and tasks supplied", () => {
  const base = {
    models: ["openai/gpt-6", "anthropic/claude-x"],
    currentModel: "openai/gpt-6",
    currentMode: "guarded" as const,
    nowMs: NOW_MS,
    sessions: [{ sessionId: "s1", title: "first", updatedAt: at(10) }],
  };
  const extras = { jobs: [job({ id: "run-0000aaaa" })], tasks: [task({ id: "bash-0000aaaa" })] };

  test.each(["model", "mode", "effort", "resume"] as const)("AC-15 %s kind is unchanged", (kind) => {
    const plain = pickerModel({ ...base, kind });
    expect(plain.entries.length).toBeGreaterThan(0);
    expect(pickerModel({ ...base, ...extras, kind })).toEqual(plain);
  });
});

describe("jobs picker detail layout", () => {
  const theme = resolveChatTheme({ env: {}, colorLevel: 0 });
  function rows(input: Partial<PickerModelInput>, width: number) {
    return pickerLayout(jobsModel(input), { theme, width, budget: 12 }).lines.slice(2, -1).map(plainText);
  }

  test("95-column agent and shell labels keep the full state and age at 100 columns", () => {
    const tasks = [
      task({ id: "a", kind: "agent", command: "x".repeat(89) }),
      task({ id: "b", command: "y".repeat(90) }),
    ];
    const lines = rows({ tasks }, 100);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toEndWith("…  running · 1 min ago");
      expect(displayWidth(line)).toBeLessThanOrEqual(100);
    }
  });

  test("aligns a wide Unicode label with a short shell command and keeps progress and cost", () => {
    const jobs = [job({ id: "a", target: "東京".repeat(40), progress: { passed: 3, total: 7 }, cost: 1.2 })];
    const tasks = [task({ id: "b" })];
    const [long, short] = rows({ jobs, tasks }, 80);
    expect(long).toContain("…");
    expect(long).toEndWith("running · 1 min ago · 3/7 · $1.20");
    expect(short).toContain("bash bun dev");
    expect(displayWidth(long?.split("running")[0] ?? "")).toBe(displayWidth(short?.split("running")[0] ?? ""));
  });

  test("keeps tasks distinguishable when truncation hides the only difference", () => {
    const prefix = `run ${"shared-prefix-".repeat(6)}`;
    const tasks = [
      task({ id: "bash-0000aaaa", command: `${prefix}one` }),
      task({ id: "bash-0000bbbb", command: `${prefix}two` }),
    ];
    const lines = rows({ tasks }, 100);
    expect(lines[0]).toContain("bash-0000aaaa");
    expect(lines[1]).toContain("bash-0000bbbb");
    const narrow = rows({ tasks }, 40);
    expect(narrow[0]).toEndWith("aaaa  running · 1 min ago");
    expect(narrow[1]).toEndWith("bbbb  running · 1 min ago");
    for (const line of lines) {
      expect(line).toContain("running · 1 min ago");
      expect(displayWidth(line)).toBeLessThanOrEqual(100);
    }
  });

  test("does not repeat an ID already shown in the detail", () => {
    const command = "x".repeat(120);
    const tasks = [task({ id: "bash-0000aaaa", command }), task({ id: "bash-0000bbbb", command })];
    const [first] = rows({ tasks }, 100);
    expect(first).toEndWith("…  running · 1 min ago · bash-0000aaaa");
  });

  test("narrow rows show whole facts, prioritizing the state", () => {
    const tasks = [task({ id: "a", command: "x".repeat(120) })];
    expect(rows({ tasks }, 40)[0]).toEndWith("running · 1 min ago");
    expect(rows({ tasks }, 20)[0]).toEndWith("running");
    expect(rows({ tasks }, 10)[0]).not.toMatch(/ {2}r/);
  });
});
