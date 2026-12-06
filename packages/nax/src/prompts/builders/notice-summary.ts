/**
 * One-line transcript summaries of the background notices written by
 * `buildBackgroundTaskNotice`, `buildJobNotice` and `buildRunAskNotice`.
 *
 * A notice fills the transcript as one collapsed row while the model still receives
 * the whole text. Anything that is not a canonical notice line returns `undefined`,
 * so an ordinary user message keeps its user row.
 *
 * The **first line** decides which notice this is. Every builder writes its identifying line
 * there, and a later line may be a value the builder embedded — a job's note, a task's
 * command — which is not newline-sanitised, so classifying by any line would let that value's
 * own newline flip the kind. Once the kind holds, the text is read whole: one coalesced task
 * notice carries one line per task, and a task's command may itself span lines.
 */

/**
 * How a `buildBackgroundTaskNotice` task line opens: its kind, its id, then `(`. The command
 * follows, embedded as is, so it may hold `(`, `)` and newlines; the line ends at
 * `) ended: <state>,`, which is therefore not on any one line. Both regexes below are built
 * from this source so a change to the format cannot reach one and miss the other.
 */
const TASK_OPENER_SOURCE = "\\[nax-tasks\\] background (command|agent) \\S+ \\(";
/** A task notice is one whose first line opens a task, whatever its command then spans. */
const TASK_FIRST_LINE = new RegExp(`^${TASK_OPENER_SOURCE}`);
/** One token of a task notice in text order: a task's opener, or the `) ended: <state>,` closing it. */
const TASK_TOKEN = new RegExp(`${TASK_OPENER_SOURCE}|\\) ended: (\\S+?),`, "g");
/** `buildJobNotice` line; `<state>` is the single word after `ended: `, cost/note/log follow. */
const JOB_LINE = /^\[nax-jobs\] job \S+ \((\S+) (.+?)\) ended: (\S+)/;
/** `buildRunAskNotice` first line. */
const RUN_ASK_LINE = /^\[nax-jobs\] run ask (\S+)/;

const SUMMARY_SEPARATOR = " · ";

/** The kind of one task line and its state, in the order the tasks appear in the notice. */
interface TaskLine {
  readonly kind: string;
  readonly state: string;
}

function taskLines(text: string): TaskLine[] {
  const found: TaskLine[] = [];
  // The task whose opener has been read but whose `) ended: <state>,` has not.
  let open: string | undefined;
  for (const match of text.matchAll(TASK_TOKEN)) {
    const kind = match[1];
    if (kind !== undefined) {
      // An opener inside an open task's command is part of that command, not a task of its own.
      open ??= kind;
      continue;
    }
    if (open === undefined) continue;
    found.push({ kind: open, state: match[2] ?? "" });
    open = undefined;
  }
  return found;
}

/** The noun follows what the notice counted: commands, agents, or both. */
function taskNoun(kinds: ReadonlySet<string>, count: number): string {
  if (kinds.size > 1) return "background tasks";
  if (kinds.has("agent")) return count === 1 ? "background agent" : "background agents";
  return count === 1 ? "background command" : "background commands";
}

function taskSummary(tasks: readonly TaskLine[]): string {
  const counts = new Map<string, number>();
  for (const task of tasks) counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
  const noun = taskNoun(new Set(tasks.map((task) => task.kind)), tasks.length);
  const parts = [`${tasks.length} ${noun} ended`];
  for (const [state, count] of counts) parts.push(`${count} ${state}`);
  return parts.join(SUMMARY_SEPARATOR);
}

/**
 * One-line summary of a background notice; `undefined` for any other text.
 *
 * Only the notice's first line names its kind — the run-ask check included, so a run ask's
 * run-authored prose, which sits in an untrusted block below that line, can never decide the
 * summary it is drawn as. A task notice's first line only *opens* the task: the command that
 * follows it may span lines, so the text is read whole to find where each task ends.
 */
export function summarizeBackgroundNotice(text: string): string | undefined {
  const [first = ""] = text.split("\n");
  const ask = RUN_ASK_LINE.exec(first);
  if (ask !== null) return `run ask ${ask[1]} sent to the agent`;
  const job = JOB_LINE.exec(first);
  if (job !== null) return [`nax job ${job[1]} ${job[2]} ended`, job[3]].join(SUMMARY_SEPARATOR);
  if (!TASK_FIRST_LINE.test(first)) return undefined;
  const tasks = taskLines(text);
  // A task whose `) ended: <state>,` never arrives is a message, not a notice: keep its user row.
  if (tasks.length === 0) return undefined;
  return taskSummary(tasks);
}
