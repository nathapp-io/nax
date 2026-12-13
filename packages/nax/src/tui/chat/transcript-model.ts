/**
 * The chat transcript as data: the entry union the redesigned view renders and the pure
 * reducer that folds session events into it.
 *
 * Every step returns a new array in which only the changed entry is a new object, so
 * unchanged entries keep their identity. The view's per-entry layout cache depends on
 * that (US-010), which is why an event that changes nothing returns the input array
 * itself rather than a copy.
 */
import type { SessionEvent } from "@nathapp/nax-agent";
import type { JobPanelView } from "@/chat";
import type { MentionStatus } from "@/chat/mentions";

export interface ToolChild {
  readonly callId: string;
  readonly name: string;
  readonly input: unknown;
  readonly status: "running" | "ok" | "error";
}

export type TranscriptEntry =
  | {
      kind: "welcome";
      skills: number;
      commands: number;
      agents: number;
      mcpServers: number;
      mcpConnected: number;
      /** Catalog servers the lock does not list, so chat did not attach them. */
      mcpNotLocked: number;
      /** Tools the lock had withheld when the row was built; more can surface once providers resolve. */
      mcpWithheld: number;
    }
  | { kind: "user"; text: string; mentions?: readonly string[] }
  /** One mention nax expanded on send: what travelled, and the body ctrl+o reveals. */
  | { kind: "attachment"; path: string; status: MentionStatus; note: string; body: string; open?: boolean }
  /**
   * One image that travelled with a message, named by `imageNoteLabel` — or an image a
   * resumed session no longer has. The row already names its source, so it never expands.
   */
  | { kind: "image"; label: string }
  /**
   * A slash invocation the transcript knows how to draw: a skill's, or — when `origin` is
   * `"mcp"` — an MCP prompt's, whose `name` is `<server>:<prompt>` and whose row says so.
   */
  | { kind: "skill"; name: string; args: string; body: string; origin?: "mcp"; open?: boolean }
  /**
   * A background notice — a task's, a job's, a run ask's — as one collapsed row: `summary`
   * is what the row says, `text` the whole notice the model received.
   */
  | { kind: "background"; summary: string; text: string; open?: boolean }
  | { kind: "reply"; turnId: string; text: string }
  | { kind: "thinking"; turnId: string; text: string; startedAt: string; endedAt?: string; open?: boolean }
  | {
      kind: "tool";
      turnId: string;
      callId: string;
      name: string;
      input: unknown;
      startedAt: string;
      status: "running" | "ok" | "error";
      open?: boolean;
      preview?: string;
      /** Bash/Exec: where the command ran, as the result reported it; absent when it did not say. */
      sandbox?: "sandboxed" | "unsandboxed";
      /** The model a top-level agent call runs on, when the host named it. */
      model?: string;
      /** Where that model came from — `override`, `inherited`, `agent file`, … — when named. */
      modelSource?: string;
      /**
       * A running Bash call's newest output lines, kept current by `useForegroundTails` while
       * the call runs (US-005). Display only: it never reaches the model, and a finished entry
       * drops it — the result's preview is the whole story then.
       */
      liveTail?: readonly string[];
      endedAt?: string;
      children: readonly ToolChild[];
      /**
       * The entry was rebuilt from a stored transcript by `replayCall`, not observed live. A
       * resume cannot reconstruct a run's children or its span, so its card must not state
       * counts it does not have — see `agentSummary`. Display provenance only: it is never
       * persisted, and ACP replay and live entries never carry it.
       */
      replayed?: true;
    }
  | { kind: "notice"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "error"; text: string }
  /**
   * A titled listing: what a slash command shows where a reply would go. `collapsible`
   * opts in to the collapsed form — the title, then one row counting the lines ctrl+o
   * reveals — which only the jobs picker's job output asks for; every other listing stays
   * visible whole. `open` is that listing's own expansion, over the transcript's.
   */
  | { kind: "listing"; title: string; text: string; collapsible?: boolean; open?: boolean }
  | { kind: "interrupted" }
  /**
   * One finished turn's measurement (US-007): `48.2 tok/s · 1.3k out · 14s`, drawn as a
   * muted row under the reply it measures rather than as anything the model said.
   */
  | { kind: "turn-stats"; text: string }
  /**
   * A job the chat started or re-attached (chat-job-panel), drawn by `layout-job.ts` as a
   * collapsible panel: state, elapsed time, cost, story progress, the advisor's decisions
   * and the job log tail. `view` is the projection `buildJobPanelView` returns; a refresh
   * replaces the entry, so the panel's lines are re-laid out only when it changed.
   */
  | { kind: "job"; view: JobPanelView; open?: boolean };

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

type ThinkingEntry = Extract<TranscriptEntry, { kind: "thinking" }>;

type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;

/** Where an entry sits, so a shallow copy can stay shallow. */
interface Found<T> {
  readonly index: number;
  readonly entry: T;
}

/** The provider-qualified name of the `nax-agents` provider's `run` tool. */
const AGENT_RUN_TOOL = "nax-agents__run";
const COMPACTION_NOTICE = "conversation compacted";

function replaceIn<T>(items: readonly T[], index: number, item: T): readonly T[] {
  return [...items.slice(0, index), item, ...items.slice(index + 1)];
}

function findOpenThinking(entries: readonly TranscriptEntry[], turnId: string): Found<ThinkingEntry> | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === "thinking" && entry.turnId === turnId && entry.endedAt === undefined) return { index, entry };
  }
  return undefined;
}

/** The most recent tool entry matching `match`. */
function findTool(
  entries: readonly TranscriptEntry[],
  match: (entry: ToolEntry) => boolean,
): Found<ToolEntry> | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === "tool" && match(entry)) return { index, entry };
  }
  return undefined;
}

function stringField(source: unknown, field: string): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const value = Reflect.get(source, field);
  return typeof value === "string" ? value : undefined;
}

/** The task a nested subagent call carries (tagged by the host); undefined for a top-level call. */
function subagentTask(event: Pick<SessionEvent, "metadata">): string | undefined {
  return stringField(event.metadata, "subagentTask");
}

/** The running agent entry a nested call belongs under, matched by the task the host tagged. */
function findAgentParent(entries: readonly TranscriptEntry[], task: string): Found<ToolEntry> | undefined {
  return findTool(entries, (entry) => {
    if (entry.name !== AGENT_RUN_TOOL || entry.status !== "running") return false;
    return stringField(entry.input, "task") === task;
  });
}

/** Ends the turn's open thinking entry; returns the input array when there is none. */
function endThinking(entries: readonly TranscriptEntry[], turnId: string, at: string): readonly TranscriptEntry[] {
  const open = findOpenThinking(entries, turnId);
  return open ? replaceIn(entries, open.index, { ...open.entry, endedAt: at }) : entries;
}

function applyTextDelta(entries: readonly TranscriptEntry[], event: EventOf<"text_delta">): readonly TranscriptEntry[] {
  const ended = endThinking(entries, event.turnId, event.at);
  const last = ended.at(-1);
  if (last?.kind === "reply" && last.turnId === event.turnId) {
    return replaceIn(ended, ended.length - 1, { ...last, text: last.text + event.text });
  }
  return [...ended, { kind: "reply", turnId: event.turnId, text: event.text }];
}

function applyThinkingDelta(
  entries: readonly TranscriptEntry[],
  event: EventOf<"thinking_delta">,
): readonly TranscriptEntry[] {
  const open = findOpenThinking(entries, event.turnId);
  if (!open) {
    return [...entries, { kind: "thinking", turnId: event.turnId, text: event.text, startedAt: event.at }];
  }
  return replaceIn(entries, open.index, { ...open.entry, text: open.entry.text + event.text });
}

function applyToolCall(entries: readonly TranscriptEntry[], event: EventOf<"tool_call">): readonly TranscriptEntry[] {
  const ended = endThinking(entries, event.turnId, event.at);
  const task = subagentTask(event);
  const parent = task === undefined ? undefined : findAgentParent(ended, task);
  if (parent) {
    const child: ToolChild = { callId: event.callId, name: event.name, input: event.input, status: "running" };
    return replaceIn(ended, parent.index, { ...parent.entry, children: [...parent.entry.children, child] });
  }
  const model = stringField(event.metadata, "subagentModel");
  const modelSource = stringField(event.metadata, "subagentModelSource");
  return [
    ...ended,
    {
      kind: "tool",
      turnId: event.turnId,
      callId: event.callId,
      name: event.name,
      input: event.input,
      startedAt: event.at,
      status: "running",
      ...(model === undefined ? {} : { model }),
      ...(modelSource === undefined ? {} : { modelSource }),
      children: [],
    },
  ];
}

/** The agent entry a nested call's result belongs to; only a tagged result is looked up by child call. */
function findChildParent(
  entries: readonly TranscriptEntry[],
  event: EventOf<"tool_result">,
): Found<ToolEntry> | undefined {
  const task = subagentTask(event);
  return findTool(entries, (entry) => {
    if (!entry.children.some((child) => child.callId === event.callId)) return false;
    if (task === undefined) return true;
    return entry.name === AGENT_RUN_TOOL && stringField(entry.input, "task") === task;
  });
}

/**
 * A finished tool entry: everything it carried while running except its live tail, which the
 * result's preview replaces — a tail left behind would draw output the card already reports.
 */
function finished(entry: ToolEntry): ToolEntry {
  if (entry.liveTail === undefined) return entry;
  const { liveTail: _liveTail, ...rest } = entry;
  return rest;
}

function applyToolResult(
  entries: readonly TranscriptEntry[],
  event: EventOf<"tool_result">,
): readonly TranscriptEntry[] {
  const status: ToolChild["status"] = event.isError ? "error" : "ok";
  const tool = findTool(entries, (entry) => entry.turnId === event.turnId && entry.callId === event.callId);
  if (tool) {
    return replaceIn(entries, tool.index, {
      ...finished(tool.entry),
      // A nested call whose own result never came (the run moved to the background mid-call)
      // ends with the agent card, so no child row is left running.
      children: tool.entry.children.map((child) => (child.status === "running" ? { ...child, status } : child)),
      status,
      preview: event.preview,
      endedAt: event.at,
      ...(event.sandbox !== undefined ? { sandbox: event.sandbox } : {}),
    });
  }
  const parent = findChildParent(entries, event);
  if (!parent) return entries;
  const childIndex = parent.entry.children.findIndex((child) => child.callId === event.callId);
  if (childIndex < 0) return entries;
  const child = parent.entry.children[childIndex];
  const children = replaceIn(parent.entry.children, childIndex, { ...child, status });
  return replaceIn(entries, parent.index, { ...parent.entry, children });
}

function applyTurnEnd(entries: readonly TranscriptEntry[], event: EventOf<"turn_end">): readonly TranscriptEntry[] {
  const ended = endThinking(entries, event.turnId, event.at);
  if (event.status === "errored" && event.error) {
    return [...ended, { kind: "error", text: `${event.error.code}: ${event.error.message}` }];
  }
  return event.status === "cancelled" ? [...ended, { kind: "interrupted" }] : ended;
}

/**
 * Folds one session event into the transcript. The input array is never mutated: the
 * result shares every entry the event did not touch, and an event that changes nothing
 * returns the input array itself.
 */
export function reduceTranscript(entries: readonly TranscriptEntry[], event: SessionEvent): readonly TranscriptEntry[] {
  switch (event.type) {
    case "text_delta":
      return applyTextDelta(entries, event);
    case "thinking_delta":
      return applyThinkingDelta(entries, event);
    case "tool_call":
      return applyToolCall(entries, event);
    case "tool_result":
      return applyToolResult(entries, event);
    case "turn_end":
      return applyTurnEnd(entries, event);
    case "compaction":
      return [...entries, { kind: "notice", text: COMPACTION_NOTICE }];
    default:
      return entries;
  }
}
