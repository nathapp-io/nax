/** Picker lifecycle and synchronous pending effort state. */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { useCallback, useRef, useState } from "react";
import type { ChatSessionRow } from "@/chat";
import {
  type ChatHost,
  type ChatHostState,
  type ChatMode,
  cycleEffort,
  EFFORT_LEVELS,
  type EffortLevel,
  isEffortLevel,
  withEffort,
} from "@/chat";
import type { CopyChoice } from "./copy-response";
import { type FeatureRow, listFeatures } from "./feature-list";
import { helpSummary, stagesFromHelp } from "./help-picker";
import { filtersByQuery, type PickerEntry, type PickerModel, pickerModel } from "./picker-model";
import type { PickerKind } from "./slash-commands";
import type { TranscriptEntry } from "./transcript-model";
import { opensTaskView } from "./use-agent-view";

/** How many trailing lines of a task's or job's output the listing shows. */
const OUTPUT_TAIL_LINES = 40;
const NO_OUTPUT = "(no output yet)";

function pickerMode(value: string): ChatMode {
  return value === "full" ? "full" : "guarded";
}

interface PickerState {
  readonly kind: PickerKind;
  readonly modelsLoaded?: boolean;
  readonly query: string;
  readonly pending: ReadonlyMap<string, EffortLevel>;
  /** The saved sessions; absent while `listSessions()` has not settled. */
  readonly sessions?: readonly ChatSessionRow[];
  /** The repository's features; absent while `listFeatures()` has not settled. */
  readonly features?: readonly FeatureRow[];
  /** What a choice warned about, drawn under the entries until the picker closes. */
  readonly warning?: string;
  /** The copy picker's choices: the response and its code blocks, fixed when `/copy` opened it. */
  readonly copyChoices?: readonly CopyChoice[];
}

/** Updates for an open picker when its asynchronous list is ready. */
type PickerList = Pick<PickerState, "sessions" | "features" | "modelsLoaded">;

export interface ChatPickerOptions {
  readonly host: ChatHost;
  /** `useChatKeys.runControl`: every host action a choice names goes through the guard. */
  runControl(task: () => Promise<void>): Promise<boolean>;
  onError(error: unknown): void;
  /** Append a local transcript entry: what a jobs choice shows, never sent to the agent. */
  show(entry: TranscriptEntry): void;
  /** Open the full-screen view of a background agent task: what Enter on an agent row does. */
  openAgent?(id: string): void;
  /**
   * Run the command a help row names, by its unprefixed name (US-004). The screen submits the
   * line as if it had been typed, so the choice meets the turn's busy guard and the listing
   * sink exactly as a typed line does. Absent: every help row only closes the overlay.
   */
  runCommand?(name: string): void;
  /**
   * Stage the command a disruptive help row names, as the exact slash line, into the prompt
   * (US-005). `/clear` and `/quit` are not run by their Help row: the prompt holds the line, and
   * the Return that submits it is what clears the session or closes the host — through the same
   * path a typed line takes, close confirmation included. Absent: such a row only closes.
   */
  stageCommand?(line: string): void;
  /** Put a copy choice's text on the clipboard, with the screen's copied feedback. */
  copy?(text: string): void;
}

/** What the screen holds while a picker is open. */
export interface ChatPicker {
  /** The picker the screen draws, or undefined while the input owns the bottom region. */
  readonly model: PickerModel | undefined;
  /** Open the picker a `picker` outcome named; a resume list starts loading its sessions; `/copy` passes its choices. */
  open(kind: PickerKind, copyChoices?: readonly CopyChoice[]): void;
  setQuery(query: string): void;
  /** Escape: the picker goes and nothing is chosen. */
  cancel(): void;
  /** Return: the host action the chosen entry names, or the warning an in-use session earns. */
  choose(entry: PickerEntry): void;
  cycle(entry: PickerEntry, step: 1 | -1): void;
  /** ctrl+x on a jobs row: stop a running task or cancel a running job; the picker stays open. */
  stop(entry: PickerEntry): void;
  /** The listing Enter on a jobs row draws; a lone shell's strip click opens it without the picker. */
  showOutput(entry: PickerEntry): Promise<void>;
}

/** The host action a choice names, decided by which picker asked. */
function actionFor(host: ChatHost, kind: PickerKind, entry: PickerEntry): Promise<void> {
  if (kind === "model") return host.switchTo({ model: entry.original ?? entry.value });
  if (kind === "mode") return host.switchTo({ mode: pickerMode(entry.value) });
  if (kind === "effort") {
    return isEffortLevel(entry.value)
      ? host.switchTo({ model: withEffort(host.current().model, entry.value) })
      : Promise.resolve();
  }
  return host.resume({ id: entry.value });
}

/** The state and output read of the row `id` names: a task first, then a job; undefined once neither knows it. */
function outputOf(host: ChatHost, id: string): { state: string; read: () => Promise<string> } | undefined {
  const { tasks, jobs } = host;
  const task = tasks?.get(id);
  if (tasks !== undefined && task !== undefined) {
    return { state: task.state, read: () => tasks.output(id, OUTPUT_TAIL_LINES) };
  }
  const job = jobs?.get(id);
  if (jobs === undefined || job === undefined) return undefined;
  return { state: job.state, read: () => jobs.logTail(id, OUTPUT_TAIL_LINES) };
}

/**
 * What a Help row's Return does (US-004, US-005): the empty-valued rows — the `Keyboard`
 * heading and the keys under it — only close; a row naming a command that ends the session
 * stages its line into the prompt, so the command is one the user submits; any other row's
 * command runs as a typed line does. Either callback absent leaves that row closing only.
 */
function chooseHelpRow(
  entry: PickerEntry,
  runCommand: ((name: string) => void) | undefined,
  stageCommand: ((line: string) => void) | undefined,
): void {
  if (entry.value === "") return;
  if (stagesFromHelp(entry.value)) stageCommand?.(`/${entry.value}`);
  else runCommand?.(entry.value);
}

/** The warning a row earns when ctrl+x names something that is not running. */
function notRunning(id: string): string {
  return `${id} is not running`;
}

/** The warning a held session earns: choosing it again would run two processes at once. */
function heldWarning(sessionId: string, pid: number): string {
  return `session ${sessionId} is in use by pid ${pid}`;
}

/** The model one picker state draws, read against the session it is shown over. */
function modelOf(state: PickerState, current: ChatHostState, host: ChatHost): PickerModel {
  return pickerModel({
    kind: state.kind,
    query: state.query,
    pending: state.pending,
    models: host.models,
    loadingModels: host.modelsReady !== undefined && !state.modelsLoaded,
    // US-006: the models used last come first, with the effort each was used at.
    ...(host.recentModels === undefined ? {} : { recents: host.recentModels() }),
    effortLevels: host.effortLevels?.(current.model) ?? EFFORT_LEVELS,
    currentModel: current.model,
    currentMode: current.mode,
    // A full-mode row states the sandbox posture the session really has (US-003).
    ...(current.sandbox === undefined ? {} : { sandbox: current.sandbox }),
    // A bound call: `modelNote` is a method on the host, so the bare reference would lose `this`.
    modelNote: (model) => host.modelNote?.(model),
    ...(state.kind === "jobs" && host.jobs ? { jobs: host.jobs.list() } : {}),
    ...(state.kind === "jobs" && host.tasks ? { tasks: host.tasks.list() } : {}),
    // The help overlay counts what the slash menu lists, which only the host's catalog knows.
    ...(state.kind === "help" ? { helpSummary: helpSummary(host) } : {}),
    ...(state.sessions === undefined ? {} : { sessions: state.sessions }),
    ...(state.features === undefined ? {} : { features: state.features }),
    ...(state.warning === undefined ? {} : { warning: state.warning }),
    ...(state.copyChoices === undefined ? {} : { copyChoices: state.copyChoices }),
  });
}

/**
 * The picker the screen shows, and the three things its keys do. The screen owns the draft
 * and the transcript; the picker owns only the list it is showing.
 *
 * A resume list is asynchronous, so what it is waiting on has to outlive the render that
 * asked for it: `openings` counts every opening and closing, and a `listSessions()` that
 * settles after the list it was opened for is gone is dropped. That is what makes a
 * rejection after an escape — or after a second `/resume` — neither an error the user never
 * asked about nor a stale list over the wrong picker.
 */
export function useChatPicker({
  host,
  runControl,
  onError,
  show,
  openAgent,
  runCommand,
  stageCommand,
  copy,
}: ChatPickerOptions): ChatPicker {
  const [state, setState] = useState<PickerState | undefined>(undefined);
  /** Counts openings, so a `listSessions()` that settles late is dropped rather than drawn. */
  const openings = useRef(0);
  // Updated before scheduling a render: repeated arrows and Return share the newest map.
  const pending = useRef<ReadonlyMap<string, EffortLevel>>(new Map());

  const cancel = useCallback((): void => {
    openings.current += 1;
    pending.current = new Map();
    setState(undefined);
  }, []);

  /**
   * One picker's asynchronous list: drawn under the picker it was opened for, or — when the
   * read fails — closing the picker and handing the error to the screen, the way a failed
   * session listing has always been reported.
   */
  const loadList = useCallback(
    (opening: number, rows: Promise<PickerList>): void => {
      void rows.then(
        (loaded) => {
          if (openings.current !== opening) return;
          setState((current) => (current === undefined ? current : { ...current, ...loaded }));
        },
        (error: unknown) => {
          if (openings.current !== opening) return;
          openings.current += 1;
          setState(undefined);
          onError(error);
        },
      );
    },
    [onError],
  );

  const open = useCallback(
    (kind: PickerKind, copyChoices?: readonly CopyChoice[]): void => {
      openings.current += 1;
      const opening = openings.current;
      pending.current = new Map();
      setState({ kind, query: "", pending: pending.current, ...(copyChoices === undefined ? {} : { copyChoices }) });
      // Re-read the live rows without resetting a query typed during discovery.
      if (kind === "model" && host.modelsReady !== undefined) {
        loadList(
          opening,
          host.modelsReady.then(() => ({ modelsLoaded: true })),
        );
        return;
      }
      // Both lists are read after the picker is already drawn, so it says `loading…` while the
      // read runs; a feature row is a repository feature, a resume row a saved session.
      if (kind === "feature") {
        loadList(
          opening,
          listFeatures(host.repoRoot).then((features) => ({ features })),
        );
        return;
      }
      if (kind !== "resume") return;
      loadList(
        opening,
        host.listSessions().then((sessions) => ({ sessions })),
      );
    },
    [host, loadList],
  );

  /** One listing with the row's output, or a notice when the row has gone; a failed read is an error entry. */
  const showOutput = useCallback(
    async (entry: PickerEntry): Promise<void> => {
      const found = outputOf(host, entry.value);
      if (found === undefined) {
        show({ kind: "notice", text: `${entry.value} is no longer listed` });
        return;
      }
      try {
        const output = await found.read();
        // Forty lines of job output would bury the conversation, so this listing opens
        // collapsed: its title, then the count of lines ctrl+o reveals.
        show({
          kind: "listing",
          title: `${entry.label} · ${found.state}`,
          text: output === "" ? NO_OUTPUT : output,
          collapsible: true,
        });
      } catch (error) {
        onError(error);
      }
    },
    [host, show, onError],
  );

  const choose = useCallback(
    (entry: PickerEntry): void => {
      const kind = state?.kind;
      if (kind === undefined) return;
      // Output is read from the registries, not the session: no host control, so it works mid-turn.
      if (kind === "jobs") {
        openings.current += 1;
        setState(undefined);
        // An agent row opens the run's whole conversation, a shell row its live view where the
        // host reports shell output; any other row — a shell's on a host without one, and a job's
        // always — lists its output.
        if (openAgent !== undefined && opensTaskView(host, entry.value)) openAgent(entry.value);
        else void showOutput(entry);
        return;
      }
      // The help overlay answers no host control of its own (US-003): its rows name no session
      // action, so nothing is resumed and nothing is switched — which is what keeps a built-in's
      // name from reaching `actionFor`. It closes first, so its lifecycle cleanup has already
      // run when the command it names starts; what the row's Return then does — stage the line
      // or run it (US-004, US-005) — is `chooseHelpRow`'s single decision.
      if (kind === "help") {
        openings.current += 1;
        setState(undefined);
        chooseHelpRow(entry, runCommand, stageCommand);
        return;
      }
      // A copy row names a choice by index; the clipboard is local, so it works mid-turn.
      if (kind === "copy") {
        const text = state?.copyChoices?.[Number(entry.value)]?.text;
        openings.current += 1;
        setState(undefined);
        if (text !== undefined) copy?.(text);
        return;
      }
      // A feature row names a feature, not a session: the row goes and the screen runs the line
      // a typed `/feature <name>` would, so the command's own checks — a spec that was deleted
      // between listing and choosing, an invalid name — are the ones that answer (US-004).
      if (kind === "feature") {
        openings.current += 1;
        setState(undefined);
        runCommand?.(`feature ${entry.value}`);
        return;
      }
      // A session another process holds is not resumed from here: the row warns instead, and
      // the list stays open so the user can pick another one. The authoritative lock is the
      // host's (`host.resume`), which is why this is only what the storage layer reported.
      if (kind === "resume" && entry.heldPid !== undefined) {
        const warning = heldWarning(entry.value, entry.heldPid);
        setState((current) => (current === undefined ? current : { ...current, warning }));
        return;
      }
      // The list has answered: it goes whether the host accepts the choice or not, so the
      // input is back for the error entry a rejection leaves behind.
      openings.current += 1;
      setState(undefined);
      const level = pending.current.get(entry.value);
      const chosen =
        kind === "model" && level !== undefined ? { ...entry, original: withEffort(entry.value, level) } : entry;
      pending.current = new Map();
      void runControl(() => actionFor(host, kind, chosen));
    },
    [state, host, runControl, showOutput, openAgent, runCommand, stageCommand, copy],
  );

  /** Draw `warning` (or clear it) on the picker that is open now; a picker closed since is left alone. */
  const warn = useCallback((opening: number, warning: string | undefined): void => {
    if (openings.current !== opening) return;
    setState((current) => {
      if (current === undefined) return current;
      const { warning: _previous, ...rest } = current;
      return warning === undefined ? rest : { ...rest, warning };
    });
  }, []);

  /** Cancel a running job once the registry says this chat may; a refusal or failure becomes the warning. */
  const cancelJob = useCallback(
    async (id: string, opening: number): Promise<void> => {
      const jobs = host.jobs;
      if (jobs === undefined) return;
      try {
        const verdict = await jobs.canCancel(id);
        if (verdict.ok) await jobs.cancel(id);
        warn(opening, verdict.ok ? undefined : verdict.message);
      } catch (error) {
        warn(opening, errorMessage(error));
      }
    },
    [host, warn],
  );

  // No host control: a stop acts on jobs and tasks, not on the session, so it works mid-turn.
  const stop = useCallback(
    (entry: PickerEntry): void => {
      if (state?.kind !== "jobs") return;
      const opening = openings.current;
      const id = entry.value;
      const found = host.tasks?.get(id);
      if (host.tasks !== undefined && found !== undefined) {
        if (found.state !== "running") {
          warn(opening, notRunning(id));
          return;
        }
        try {
          host.tasks.stop(id);
          warn(opening, undefined);
        } catch (error) {
          warn(opening, errorMessage(error));
        }
        return;
      }
      if (host.jobs?.get(id)?.state === "running") void cancelJob(id, opening);
      else warn(opening, notRunning(id));
    },
    [state?.kind, host, warn, cancelJob],
  );

  const current = state === undefined ? undefined : host.current();
  const model = state === undefined || current === undefined ? undefined : modelOf(state, current, host);
  const setQuery = useCallback((query: string): void => {
    setState((current) => (current !== undefined && filtersByQuery(current.kind) ? { ...current, query } : current));
  }, []);
  const cycle = useCallback(
    (entry: PickerEntry, step: 1 | -1): void => {
      if (state?.kind !== "model") return;
      const initial = entry.effortLabel ?? "default";
      const level = pending.current.get(entry.value) ?? (isEffortLevel(initial) ? initial : "default");
      const next = new Map(pending.current);
      next.set(entry.value, cycleEffort(level, step, host.effortLevels?.(entry.value) ?? EFFORT_LEVELS));
      pending.current = next;
      setState((current) => (current?.kind === "model" ? { ...current, pending: next } : current));
    },
    [state?.kind, host],
  );
  return { model, open, cancel, choose, setQuery, cycle, stop, showOutput };
}
