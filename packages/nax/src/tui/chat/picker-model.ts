/** Pure picker rows, filtering, and host-choice metadata. */
import { parseModelSpec } from "@nathapp/nax-agent";
import {
  acpModelLabel,
  type ChatHostState,
  type ChatMode,
  type ChatSessionRow,
  EFFORT_LEVELS,
  type EffortLevel,
  isChatAcpModel,
  modelEffort,
  sessionTitleText,
} from "@/chat";
import type { BackgroundTask } from "@/chat/background/task-types";
import type { ChatJob } from "@/chat/jobs/job-types";
import { COPY_TITLE, type CopyChoice, copyPickerModel } from "./copy-response";
import { type FeatureRow, MAX_FEATURE_PICKER_ROWS } from "./feature-list";
import { HELP_TITLE, helpPickerModel } from "./help-picker";
import { oneLine } from "./layout-lines";
import { pickerTime } from "./relative-time";
import type { PickerKind } from "./slash-commands";
import { sanitizeText } from "./styled-line";
import { wideningItems } from "./widening-preview";

const LOADING = "loading…";
const NO_SESSIONS = "no saved sessions";
const NO_JOBS = "no jobs or tasks";
const NO_FEATURES = "no features with a spec.md";
/** The most jobs-picker rows built from the registries; the Picker's viewport cap is separate. */
export const MAX_JOB_PICKER_ROWS = 20;
/** Ended jobs and tasks the picker keeps after the running ones; older ended rows are counted, not drawn (#2817). */
export const MAX_ENDED_JOB_PICKER_ROWS = 5;

/**
 * The title each kind of picker draws, in the words the design fixes. The help overlay's title
 * is `HELP_TITLE`, which `help-picker.ts` also draws its model with, so the entry here is what
 * keeps this record exhaustive over `PickerKind` rather than a second copy of the words.
 */
const TITLES = {
  model: "Switch model",
  resume: "Resume a session",
  mode: "Permission mode",
  effort: "Reasoning effort",
  jobs: "Jobs and tasks · enter output · ctrl+x stop",
  help: HELP_TITLE,
  feature: "Load a feature",
  copy: COPY_TITLE,
} as const satisfies Record<PickerKind, string>;

/**
 * The permission modes in the order the picker offers them, with what each one means. Full is
 * the mode a widening grants, so its row states the three facts the widening preview does
 * rather than the old "never asks" — web approvals still ask, and the sandbox posture is the
 * session's own (US-003) — which are composed per row, at the width the row has, from
 * `wideningItems`.
 */
const MODE_CHOICES = [
  { mode: "guarded", detail: "asks before risky actions" },
  { mode: "full", detail: undefined },
] as const satisfies readonly { readonly mode: ChatMode; readonly detail: string | undefined }[];

/**
 * Injected seams. `now` is the clock a session row's relative time is read at, so a picker's
 * rows and the test that asserts them measure against the same instant.
 */
export const _pickerDeps = { now: (): number => Date.now() };

/** One row a picker offers, and what choosing it names. */
export interface PickerEntry {
  /** A base model, permission mode, or session id. */
  readonly value: string;
  readonly label: string;
  /** The configured (or current) model id, preserved until effort is cycled. */
  readonly original?: string;
  /** Raw suffix text, default, or the pending cycled level. */
  readonly effortLabel?: string;
  /** The muted effort, mode explanation, or session age column. */
  readonly detail?: string;
  /**
   * What the detail states, as facts the picker packs into the columns its row has left
   * (US-003). The `/mode` picker's full row names the widening preview's three facts this way,
   * so a narrow row shows the ones that fit rather than cutting one in half.
   */
  readonly detailItems?: readonly string[];
  /** True for the value the session is already on. */
  readonly current?: boolean;
  /** The process holding a saved session, when the storage layer reports one. */
  readonly heldPid?: number;
}

/** The single row a picker draws under its entries: `loading…`, or what a choice warned about. */
export interface PickerNote {
  readonly text: string;
  readonly tone: "muted" | "warning";
}

/** What one picker shows: the title it carries and the rows it offers. */
export interface PickerModel {
  readonly kind: PickerKind;
  readonly query?: string;
  readonly title: string;
  readonly entries: readonly PickerEntry[];
  /** Full model choices, so queued query edits can broaden matches before the next render. */
  readonly allEntries?: readonly PickerEntry[];
  readonly note?: PickerNote;
}

export interface PickerModelInput {
  readonly pending?: ReadonlyMap<string, EffortLevel>;
  readonly effortLevels?: readonly EffortLevel[];
  readonly kind: PickerKind;
  readonly query?: string;
  /** The host's models, in catalogue order — the model picker's rows. */
  readonly models: readonly string[];
  /** The models used recently, newest first, with the effort each was used at (US-006). */
  readonly recents?: readonly string[];
  /** The model the session is on, marked `(current)`. */
  readonly currentModel: string;
  /** The permission mode the session is on, marked `(current)`. */
  readonly currentMode: ChatMode;
  /** The session's sandbox, so the full mode's row states the posture it really has (US-003). */
  readonly sandbox?: ChatHostState["sandbox"];
  /** The saved sessions; absent while `listSessions()` has not settled. */
  readonly sessions?: readonly ChatSessionRow[];
  /** What a choice warned about — a session another process holds. */
  readonly warning?: string;
  readonly nowMs?: number;
  /** The chat's jobs — the jobs picker's rows. */
  readonly jobs?: readonly ChatJob[];
  /** The host's background tasks — the jobs picker's rows alongside the jobs. */
  readonly tasks?: readonly BackgroundTask[];
  /** The repository's features; absent while `listFeatures()` has not settled. */
  readonly features?: readonly FeatureRow[];
  /** Why a model's row cannot be used right now (an ACP agent that is not installed), if it cannot. */
  readonly modelNote?: (model: string) => string | undefined;
  /** The catalog summary the help overlay draws under its rows; absent on an empty catalog or an ACP brain. */
  readonly helpSummary?: string;
  /** The response and its code blocks — the copy picker's rows. */
  readonly copyChoices?: readonly CopyChoice[];
}

/** Display-safe single-row text: a model string and a session's title are not the theme's. */
export function displayText(text: string): string {
  return oneLine(sanitizeText(text));
}

/** One model row's inputs: the base it names, the id it re-selects, and where it came from. */
interface ModelRow {
  readonly base: string;
  readonly original: string;
  /** Named by the recent-model list rather than by the catalogue. */
  readonly recent: boolean;
}

/**
 * One row per base: the recently used bases first (newest first), then the catalogue's
 * remainder in catalogue order. A recent base the host no longer offers has no row at all, and
 * a base both lists name is listed once — by its recent row.
 */
function modelRows(input: PickerModelInput): readonly ModelRow[] {
  const catalogue = new Map<string, string>();
  for (const original of input.models) {
    const base = parseModelSpec(original).model;
    if (!catalogue.has(base)) catalogue.set(base, original);
  }
  const recents = new Map<string, string>();
  for (const stored of input.recents ?? []) {
    const base = parseModelSpec(stored).model;
    if (!catalogue.has(base) || recents.has(base)) continue;
    recents.set(base, stored);
  }
  return [
    ...Array.from(recents, ([base, original]) => ({ base, original, recent: true })),
    ...Array.from(catalogue)
      .filter(([base]) => !recents.has(base))
      .map(([base, original]) => ({ base, original, recent: false })),
  ];
}

/**
 * One row: its base, the id choosing it re-selects, and the effort that id carries. A recent
 * row re-selects the id it was used with, so the remembered effort comes back; a catalogue row
 * defers to the session's own id, whose effort may have been cycled since the catalogue was read.
 */
function modelEntry(input: PickerModelInput, row: ModelRow, currentBase: string): PickerEntry {
  const current = row.base === currentBase;
  const original = current && !row.recent ? input.currentModel : row.original;
  const effortLabel = input.pending?.get(row.base) ?? parseModelSpec(original).effort ?? "default";
  const note = input.modelNote?.(row.base);
  const detail = note !== undefined ? `unavailable: ${note}` : `${row.recent ? "recent · " : ""}effort ${effortLabel}`;
  return {
    value: row.base,
    label: displayText(isChatAcpModel(row.base) ? acpModelLabel(row.base) : row.base),
    original,
    effortLabel,
    detail: displayText(detail),
    current,
  };
}

function modelEntries(input: PickerModelInput): readonly PickerEntry[] {
  const currentBase = parseModelSpec(input.currentModel).model;
  return modelRows(input).map((row) => modelEntry(input, row, currentBase));
}

/** Shared by rendering and queued input: both resolve the same case-insensitive matches. */
export function matchingEntries(entries: readonly PickerEntry[], query: string): readonly PickerEntry[] {
  const needle = query.toLowerCase();
  return entries.filter((entry) => entry.value.toLowerCase().includes(needle));
}

/** The mode rows: what each mode does, the session's own marked. */
function modeEntries(input: PickerModelInput): readonly PickerEntry[] {
  return MODE_CHOICES.map((choice) => ({
    value: choice.mode,
    label: choice.mode,
    ...(choice.detail === undefined ? { detailItems: wideningItems(input.sandbox) } : { detail: choice.detail }),
    current: choice.mode === input.currentMode,
  }));
}

/** One saved session: its title (or the id that stands in for one), its age and its holder. */
function sessionEntry(row: ChatSessionRow, nowMs: number): PickerEntry {
  const title = sessionTitleText(row.title, row.sessionId);
  const updated = pickerTime(row.updatedAt, nowMs);
  return {
    value: row.sessionId,
    label: displayText(title),
    ...(updated === "" ? {} : { detail: updated }),
    ...(row.heldByPid === undefined ? {} : { heldPid: row.heldByPid }),
  };
}

/**
 * The row a resume list draws under its entries, when it has one: what a choice warned
 * about outranks the state of the list, because a warning is a consequence of what the user
 * just did. A list still loading says so, and an empty one is not an error.
 */
function resumeNote(input: PickerModelInput): PickerNote | undefined {
  if (input.warning !== undefined) return { text: input.warning, tone: "warning" };
  if (input.sessions === undefined) return { text: LOADING, tone: "muted" };
  return input.sessions.length === 0 ? { text: NO_SESSIONS, tone: "muted" } : undefined;
}

/** The time part of a jobs row's detail, with its separator, or nothing when there is no time. */
function ageSuffix(startedAt: string, nowMs: number): string {
  const age = pickerTime(startedAt, nowMs);
  return age === "" ? "" : ` · ${age}`;
}

/** One job: `<kind> <target>` (a bot job's target is a PR number), its state, age, progress and cost. */
function jobEntry(job: ChatJob, nowMs: number): PickerEntry {
  const target = job.kind === "bot_review" || job.kind === "bot_fix" ? `#${job.target}` : job.target;
  const progress = job.progress === undefined ? "" : ` · ${job.progress.passed}/${job.progress.total}`;
  const cost = job.cost === undefined ? "" : ` · $${job.cost.toFixed(2)}`;
  return {
    value: job.id,
    label: displayText(`${job.kind} ${target}`),
    detail: `${job.state}${ageSuffix(job.startedAt, nowMs)}${progress}${cost}`,
  };
}

/**
 * One background task: its command on a single row, its state and age. A strip click on a lone
 * shell reads the same row the jobs picker's Enter does, so its output lists under the same title.
 */
export function taskEntry(task: BackgroundTask, nowMs: number): PickerEntry {
  return {
    value: task.id,
    label: displayText(`${task.kind === "agent" ? "agent" : "bash"} ${task.command}`),
    detail: `${task.state}${ageSuffix(task.startedAt, nowMs)}`,
  };
}

/** How many leading id characters a resume row appends: the span `untitled <id>` already shows. */
const SHORT_ID_CHARS = 8;

/**
 * The entries with a short id added to the detail of every row whose label another returned row
 * shares, and only those: two sessions saved under one title, or two jobs running the same target,
 * are otherwise drawn as identical rows. Labels are counted among the rows the model returns, so a
 * row the jobs picker's caps left out cannot make a drawn row look duplicated. A row that has no
 * detail gets the id as its whole detail.
 */
function withSharedLabelIds(entries: readonly PickerEntry[], idOf: (value: string) => string): readonly PickerEntry[] {
  const labels = new Map<string, number>();
  for (const entry of entries) labels.set(entry.label, (labels.get(entry.label) ?? 0) + 1);
  return entries.map((entry) => {
    if ((labels.get(entry.label) ?? 0) < 2) return entry;
    const id = idOf(entry.value);
    return { ...entry, detail: entry.detail === undefined || entry.detail === "" ? id : `${entry.detail} · ${id}` };
  });
}

/** The resume picker's disambiguation: the id's first characters, which the untitled label already shows. */
function resumeEntries(rows: readonly ChatSessionRow[], nowMs: number): readonly PickerEntry[] {
  return withSharedLabelIds(
    rows.map((row) => sessionEntry(row, nowMs)),
    (value) => value.slice(0, SHORT_ID_CHARS),
  );
}

interface JobRow {
  readonly running: boolean;
  readonly startedMs: number;
  readonly entry: PickerEntry;
}

/** Running rows first, then newest `startedAt` first, then `value` ascending. */
function compareJobRows(a: JobRow, b: JobRow): number {
  if (a.running !== b.running) return a.running ? -1 : 1;
  if (a.startedMs !== b.startedMs) return a.startedMs > b.startedMs ? -1 : 1;
  if (a.entry.value === b.entry.value) return 0;
  return a.entry.value < b.entry.value ? -1 : 1;
}

/** The picker's rows, with what was counted but not drawn. */
interface JobRows {
  readonly entries: readonly PickerEntry[];
  readonly running: number;
  readonly ended: number;
  /** Ended rows left out by MAX_ENDED_JOB_PICKER_ROWS. */
  readonly hiddenEnded: number;
}

/**
 * Jobs and tasks merged into one deterministic list: every running row (capped at
 * MAX_JOB_PICKER_ROWS), then only the newest ended rows. An unreadable start sorts oldest.
 */
function jobRows(input: PickerModelInput, nowMs: number): JobRows {
  const startedMs = (iso: string): number => {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };
  const rows: JobRow[] = [
    ...(input.jobs ?? []).map((job) => ({
      running: job.state === "running",
      startedMs: startedMs(job.startedAt),
      entry: jobEntry(job, nowMs),
    })),
    ...(input.tasks ?? []).map((task) => ({
      running: task.state === "running",
      startedMs: startedMs(task.startedAt),
      entry: taskEntry(task, nowMs),
    })),
  ].sort(compareJobRows);
  const running = rows.filter((row) => row.running);
  const ended = rows.filter((row) => !row.running);
  const shownEnded = ended.slice(0, MAX_ENDED_JOB_PICKER_ROWS);
  return {
    entries: [...running, ...shownEnded].slice(0, MAX_JOB_PICKER_ROWS).map((row) => row.entry),
    running: running.length,
    ended: ended.length,
    hiddenEnded: ended.length - shownEnded.length,
  };
}

/**
 * Once anything has ended, the note under the rows counts what is running and what ended, and how
 * many older ended rows were left out, so the active work is not lost among finished rows (#2817).
 */
function jobsCountNote({ running, ended, hiddenEnded }: JobRows): PickerNote | undefined {
  if (ended === 0) return undefined;
  const hidden = hiddenEnded > 0 ? ` · ${hiddenEnded} older not shown` : "";
  return { text: `${running} running · ${ended} ended${hidden}`, tone: "muted" };
}

/** The jobs picker: no filtering, no current row; a warning outranks the empty and count notes. */
function jobsPickerModel(input: PickerModelInput): PickerModel {
  const rows = jobRows(input, input.nowMs ?? _pickerDeps.now());
  const note: PickerNote | undefined =
    input.warning !== undefined
      ? { text: input.warning, tone: "warning" }
      : rows.entries.length === 0
        ? { text: NO_JOBS, tone: "muted" }
        : jobsCountNote(rows);
  // A job or task's own id is what distinguishes two rows drawn under one label.
  const entries = withSharedLabelIds(rows.entries, (value) => value);
  return { kind: "jobs", title: TITLES.jobs, entries, ...(note === undefined ? {} : { note }) };
}

/** One feature: its name, and when its spec last changed followed by whether it has a PRD. */
function featureEntry(row: FeatureRow, nowMs: number): PickerEntry {
  const when = pickerTime(row.specModifiedAt, nowMs);
  const prd = row.hasPrd ? "prd" : "spec only";
  return {
    value: row.name,
    label: displayText(row.name),
    // A spec whose time could not be read has no time part, so nothing precedes the separator.
    detail: when === "" ? prd : `${when} · ${prd}`,
  };
}

/**
 * The row a feature list draws under its entries: a list still loading says so, an empty one
 * notes that no feature has a spec, and the rows the cap left out are counted — the count says
 * how to reach them, since the picker does not filter and there is no second page.
 */
function featureNote(features: readonly FeatureRow[] | undefined, shown: number): PickerNote | undefined {
  if (features === undefined) return { text: LOADING, tone: "muted" };
  if (features.length === 0) return { text: NO_FEATURES, tone: "muted" };
  const hidden = features.length - shown;
  return hidden === 0 ? undefined : { text: `${hidden} older not shown · type /feature <name>`, tone: "muted" };
}

/** The feature picker: no filtering, no current row; newest spec first is the reader's order. */
function featurePickerModel(input: PickerModelInput): PickerModel {
  const nowMs = input.nowMs ?? _pickerDeps.now();
  const features = input.features;
  const entries = (features ?? []).slice(0, MAX_FEATURE_PICKER_ROWS).map((row) => featureEntry(row, nowMs));
  const note = featureNote(features, entries.length);
  return { kind: "feature", title: TITLES.feature, entries, ...(note === undefined ? {} : { note }) };
}

/** The rows one kind of picker offers. */
export function pickerModel(input: PickerModelInput): PickerModel {
  // The help overlay is its own list — built-ins, keys and a summary note (US-003).
  if (input.kind === "help") return helpPickerModel({ summary: input.helpSummary });
  if (input.kind === "jobs") return jobsPickerModel(input);
  if (input.kind === "feature") return featurePickerModel(input);
  if (input.kind === "copy") return copyPickerModel(input.copyChoices ?? []);
  if (input.kind === "mode") return { kind: "mode", title: TITLES.mode, entries: modeEntries(input) };
  if (input.kind === "effort") {
    const current = modelEffort(input.currentModel);
    return {
      kind: "effort",
      title: TITLES.effort,
      entries: (input.effortLevels ?? EFFORT_LEVELS).map((level) => ({
        value: level,
        label: level,
        current: level === current,
      })),
    };
  }
  if (input.kind === "model") {
    const allEntries = modelEntries(input);
    const entries = matchingEntries(allEntries, input.query ?? "");
    return {
      kind: "model",
      title: TITLES.model,
      entries,
      allEntries,
      query: input.query ?? "",
      ...(entries.length === 0 ? { note: { text: "no models match", tone: "muted" as const } } : {}),
    };
  }
  const nowMs = input.nowMs ?? _pickerDeps.now();
  const sessions = input.sessions ?? [];
  const note = resumeNote(input);
  return {
    kind: "resume",
    title: TITLES.resume,
    entries: resumeEntries(sessions, nowMs),
    ...(note === undefined ? {} : { note }),
  };
}
