/** Repo-scoped detached jobs. Records and log paths are machine-local. */
import { closeSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { NaxError } from "@/errors";
import { CHAT_ASKS_FLAG, writeChatHeartbeat } from "@/interaction";
import { getLogger } from "@/logger";
import { buildJobNotice } from "@/prompts";
import { isWithinRoot } from "../target-repo";
import { readRunProgress, resolveJobOutcome } from "./job-outcome";
import { jobAsksDir, jobLogPath, jobsDir, newJobId, readJobRecords, writeJobRecord } from "./job-store";
import { type ChatJob, type ChatJobKind, isRunJobKind } from "./job-types";
import { type LogTailOptions, readTailLines } from "./log-tail";

export const JOB_POLL_MS = 2_000;
export const CANCEL_GRACE_MS = 10_000;
export const JOB_LOG_TAIL_LINES = 40;
const ASK_SECRET_BYTES = 32;

export interface JobRunnerOptions {
  readonly repoRoot: string;
  readonly outputDir: string;
  readonly now: () => Date;
}
export interface StartJobRequest {
  readonly kind: ChatJobKind;
  readonly target: string;
  readonly argv: readonly string[];
  /** Directory the child runs in; defaults to the runner's repoRoot. */
  readonly cwd?: string;
  readonly sessionId: string;
  readonly approvedAt: string;
  readonly chainId?: string;
  readonly chainStep?: number;
}
export interface ChatJobs {
  /** A launched child remains managed on record-write failure; the returned note warns not to retry. */
  start(request: StartJobRequest): Promise<ChatJob>;
  /** Every job of this repo the runner knows, newest first. */
  list(): readonly ChatJob[];
  get(id: string): ChatJob | undefined;
  /** Memory-only authentication for jobs launched by this chat, never recovered from records. */
  askSecret?(id: string): Uint8Array | undefined;
  /** Jobs in state running, newest first. */
  running(): readonly ChatJob[];
  /** Running jobs this runner spawned (not re-attached ones). */
  owned(): readonly ChatJob[];
  /** Persists cancellation, sends SIGINT, then SIGTERM after CANCEL_GRACE_MS if still alive. */
  cancel(id: string): Promise<ChatJob>;
  /** Checks running state and owned or verified re-attached identity, without signalling. */
  canCancel(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
  /** Loads this repo's records once; idempotent. */
  attach(): Promise<void>;
  /** The job's last lines; with `nonEmpty` the last lines that are not blank. */
  logTail(id: string, lines?: number, opts?: LogTailOptions): Promise<string>;
  /** Oldest queued notice, left in the queue. */
  peekNotice(): string | undefined;
  /** Returns and removes the oldest queued notice. */
  takeNotice(): string | undefined;
  onChange(listener: () => void): () => void;
  /** Stops polling and timers; never kills a child. */
  dispose(): void;
}

interface OwnedChild {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdin?: { write(data: string): number | Promise<number>; end(): number | Promise<number> } | null;
  unref(): void;
}
interface SpawnOptions {
  cwd: string;
  detached: true;
  stdin: "ignore" | "pipe";
  stdout: number;
  stderr: number;
}
export const _jobRunnerDeps = {
  // spawn-deadline: chat jobs run until they finish or are cancelled
  // nax-git-env-allow: launches the nax CLI, not git; Git subprocesses harden their own environment.
  spawn: (argv: readonly string[], options: SpawnOptions): OwnedChild => Bun.spawn([...argv], options),
  kill: (pid: number, signal: NodeJS.Signals): boolean => process.kill(pid, signal),
  isProcessAlive: (pid: number): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    } // Dead or inaccessible PID.
  },
  // Cancellable timers for polling and cancellation escalation (US-006/007).
  setTimeout: (callback: () => void, ms: number): ReturnType<typeof setTimeout> | number =>
    globalThis.setTimeout(callback, ms),
  clearTimeout: (handle: ReturnType<typeof setTimeout> | number): void => globalThis.clearTimeout(handle),
  openLog: (path: string): number => openSync(path, "a"),
  closeLog: (fd: number): void => closeSync(fd),
  mkdir: mkdirSync,
  createAsksDir: async (dir: string, now: Date): Promise<void> => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await writeChatHeartbeat(dir, now);
  },
  randomSecret: (): Uint8Array => crypto.getRandomValues(new Uint8Array(ASK_SECRET_BYTES)),
};

class DetachedJobs implements ChatJobs {
  private readonly records = new Map<string, ChatJob>();
  private readonly secrets = new Map<string, Uint8Array>();
  private readonly ownedIds = new Set<string>();
  private readonly observedExits = new Map<string, number>();
  private readonly pendingTerminals = new Map<string, ChatJob>();
  private readonly notices: string[] = [];
  private readonly listeners = new Set<() => void>();
  private attachment?: Promise<void>;
  private pollTimer?: ReturnType<typeof setTimeout> | number;
  private readonly graceTimers = new Map<string, ReturnType<typeof setTimeout> | number>();
  private readonly mutations = new Map<string, Promise<void>>();
  private polling = false;
  private disposed = false;
  private launchesClosed = false;
  private readonly launches = new Set<Promise<ChatJob>>();

  constructor(private readonly options: JobRunnerOptions) {}

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (cause) {
        this.warn(cause);
      }
    }
  }
  /**
   * The completion notice for `job`, naming the job's repository relative to this chat's folder when
   * it ran in a nested nax project: every command the notice prescribes has to be scoped to it.
   */
  private notice(job: ChatJob): string {
    return buildJobNotice({ ...job, ...this.repoScope(job.cwd) });
  }
  private repoScope(cwd: string): { readonly repo?: string } {
    const path = relative(this.options.repoRoot, cwd);
    return path === "" || isAbsolute(path) || path.startsWith("..") ? {} : { repo: path };
  }
  private warn(cause: unknown): void {
    getLogger()?.warn("chat", "Job lifecycle callback failed", { error: errorMessage(cause) });
  }
  // nax-git-env-allow: helper declaration for detached nax CLI launches, not a Git invocation.
  private spawn(request: StartJobRequest, logPath: string, secret?: Uint8Array): OwnedChild {
    _jobRunnerDeps.mkdir(jobsDir(this.options.outputDir), { recursive: true });
    const fd = _jobRunnerDeps.openLog(logPath);
    try {
      // spawn-deadline: chat jobs run until they finish or are cancelled
      // nax-git-env-allow: request.argv invokes nax plan/run/bot, not git.
      return _jobRunnerDeps.spawn(request.argv, {
        cwd: request.cwd ?? this.options.repoRoot,
        detached: true,
        stdin: secret ? "pipe" : "ignore",
        stdout: fd,
        stderr: fd,
      });
    } finally {
      _jobRunnerDeps.closeLog(fd);
    }
  }
  async start(request: StartJobRequest): Promise<ChatJob> {
    if (this.launchesClosed) {
      throw new NaxError("[chat] the chat closed; cannot start a nax job", "CHAT_JOB_CLOSED", { stage: "chat" });
    }
    const launch = this.launch(request);
    this.launches.add(launch);
    try {
      return await launch;
    } finally {
      this.launches.delete(launch);
    }
  }
  /** Fence new starts before waiting for already admitted launches to finish registration. */
  async stopLaunching(): Promise<void> {
    this.launchesClosed = true;
    await Promise.allSettled([...this.launches]);
  }
  private async launch(request: StartJobRequest): Promise<ChatJob> {
    const id = newJobId(request.kind);
    const logPath = jobLogPath(this.options.outputDir, id);
    const prepared = await this.prepareAsks(request, id);
    let child: OwnedChild;
    try {
      // spawn-deadline: chat jobs run until they finish or are cancelled
      // nax-git-env-allow: forwards a nax CLI job to the detached-launch helper, not git.
      child = this.spawn({ ...request, argv: prepared.argv }, logPath, prepared.secret);
    } catch (cause) {
      throw new NaxError(
        `[chat] could not start nax ${request.kind}: ${errorMessage(cause)}`,
        "CHAT_JOB_SPAWN_FAILED",
        { stage: "chat", cause },
      );
    }
    const job: ChatJob = {
      ...request,
      argv: prepared.argv,
      ...(prepared.note ? { note: prepared.note } : {}),
      schemaVersion: 1,
      id,
      logPath,
      cwd: request.cwd ?? this.options.repoRoot,
      pid: child.pid,
      startedAt: this.options.now().toISOString(),
      state: "running",
    };
    this.records.set(id, job);
    if (prepared.secret) this.secrets.set(id, prepared.secret);
    this.ownedIds.add(id);
    this.syncPoll();
    child.unref();
    // Failure to deliver or save does not undo a launch or detach its exit observer.
    // Polling, cancellation and exit finalization must not overtake the initial write.
    const saved = this.mutate(id, () => this.persistLaunch(job, child, prepared.secret));
    // Register ask ownership before exit observation can hide this job from running().
    // The initial write may still be pending when a short-lived child exits.
    this.emit();
    void child.exited
      .then(async (code) => {
        this.observedExits.set(job.id, code);
        this.clearGrace(job.id);
        await saved;
        await this.mutate(job.id, () => this.finalize(job, code));
      })
      .catch((cause) => this.warn(cause));
    const tracked = await saved;
    this.emit();
    return structuredClone(tracked);
  }
  private async prepareAsks(
    request: StartJobRequest,
    id: string,
  ): Promise<{
    argv: string[];
    secret?: Uint8Array;
    note?: string;
  }> {
    const argv = [...request.argv];
    if (request.kind === "plan") return { argv };
    const dir = jobAsksDir(this.options.outputDir, id);
    try {
      await _jobRunnerDeps.createAsksDir(dir, this.options.now());
      return { argv: [...argv, CHAT_ASKS_FLAG, dir], secret: _jobRunnerDeps.randomSecret() };
    } catch (cause) {
      this.warn(cause);
      return { argv, note: "asks will not reach the chat: ask transport could not be prepared" };
    }
  }
  private async persistLaunch(job: ChatJob, child: OwnedChild, secret?: Uint8Array): Promise<ChatJob> {
    let tracked = job;
    if (secret && !(await this.deliverSecret(child, secret))) {
      const note = "asks will not reach the chat: secret delivery failed; job already started; do not retry";
      tracked = { ...job, note: [job.note, note].filter(Boolean).join("; ") };
      this.records.set(job.id, tracked);
      this.secrets.delete(job.id);
    }
    return this.persistRunning(tracked);
  }
  private async deliverSecret(child: OwnedChild, secret: Uint8Array): Promise<boolean> {
    // A post-spawn pipe error must not turn a managed launch into a retryable spawn failure.
    if (!child.stdin) return false;
    let delivered = true;
    try {
      await child.stdin.write(`${Buffer.from(secret).toString("hex")}\n`);
    } catch (cause) {
      delivered = false;
      this.warn(cause);
    } finally {
      try {
        await child.stdin.end();
      } catch (cause) {
        delivered = false;
        this.warn(cause);
      }
    }
    return delivered;
  }
  askSecret(id: string): Uint8Array | undefined {
    return this.secrets.get(id)?.slice();
  }
  private async persistRunning(job: ChatJob): Promise<ChatJob> {
    try {
      await writeJobRecord(this.options.outputDir, job);
      return job;
    } catch (cause) {
      const note = `job ${job.id} started (pid ${job.pid}), but its running record could not be saved; do not retry; keep this chat open to track it`;
      const tracked: ChatJob = { ...job, note: [job.note, note].filter(Boolean).join("; ") };
      this.records.set(job.id, tracked);
      getLogger()?.warn("chat", note, { id: job.id, pid: job.pid, error: errorMessage(cause) });
      return tracked;
    }
  }
  private async finalize(job: ChatJob, exitCode: number): Promise<void> {
    if (!this.observedExits.has(job.id)) return;
    // The child has exited; artifact reads/writes must not leave escalation armed for a recycled PID.
    this.clearGrace(job.id);
    const disk = (await readJobRecords(this.options.outputDir)).find(
      (record) => record.id === job.id && record.cwd === job.cwd && record.pid === job.pid,
    );
    const current = this.records.get(job.id) ?? job;
    const merged: ChatJob = disk?.cancelRequested ? { ...current, cancelRequested: true } : current;
    const outcome = await resolveJobOutcome(merged, { exitCode }, job.cwd);
    const terminal: ChatJob = {
      ...(this.records.get(job.id) ?? merged),
      ...(merged.cancelRequested ? { cancelRequested: true } : {}),
      ...outcome,
      exitCode,
      endedAt: this.options.now().toISOString(),
    };
    this.records.set(job.id, terminal);
    this.ownedIds.delete(job.id);
    this.observedExits.delete(job.id);
    this.pendingTerminals.set(job.id, terminal);
    await this.saveTerminal(terminal);
    this.syncPoll();
    this.notices.push(this.notice(this.records.get(job.id) ?? terminal));
    this.emit();
  }
  private async saveTerminal(terminal: ChatJob): Promise<void> {
    try {
      await writeJobRecord(this.options.outputDir, terminal);
      this.pendingTerminals.delete(terminal.id);
      this.records.set(terminal.id, terminal);
    } catch (cause) {
      this.warn(cause);
      const note = [terminal.note, "terminal record could not be saved; will retry while this chat is open"]
        .filter(Boolean)
        .join("; ");
      this.records.set(terminal.id, { ...terminal, note });
    }
  }
  list(): readonly ChatJob[] {
    return [...this.records.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((job) => structuredClone(job));
  }
  get(id: string): ChatJob | undefined {
    return this.list().find((job) => job.id === id);
  }
  running(): readonly ChatJob[] {
    return this.list().filter((job) => job.state === "running" && !this.observedExits.has(job.id));
  }
  owned(): readonly ChatJob[] {
    return this.running().filter((job) => this.ownedIds.has(job.id));
  }
  peekNotice(): string | undefined {
    return this.notices[0];
  }
  takeNotice(): string | undefined {
    return this.notices.shift();
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private async cancellationError(id: string): Promise<NaxError | null> {
    const job = this.records.get(id);
    if (job?.state !== "running" || this.observedExits.has(id)) {
      return new NaxError(`job ${id} is not running (state ${job?.state ?? "unknown"})`, "CHAT_JOB_NOT_RUNNING", {
        stage: "chat",
      });
    }
    if (this.ownedIds.has(id) || (await readRunProgress(job, job.cwd))) return null;
    return new NaxError(
      `job ${id} was started by another chat and its pid cannot be verified; stop it from that chat or by hand`,
      "CHAT_JOB_UNVERIFIED",
      { stage: "chat" },
    );
  }
  /** Serialize intent and terminal writes so neither can resurrect or erase the other. */
  private mutate<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (this.mutations.get(id) ?? Promise.resolve()).then(action);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.mutations.set(id, settled);
    void settled.then(() => {
      if (this.mutations.get(id) === settled) this.mutations.delete(id);
    });
    return next;
  }
  cancel(id: string): Promise<ChatJob> {
    return this.mutate(id, () => this.requestCancel(id));
  }
  private async requestCancel(id: string): Promise<ChatJob> {
    const error = await this.cancellationError(id);
    if (error) throw new NaxError(`[chat] ${error.message}`, error.code, error.context);
    const current = this.records.get(id);
    if (!current) throw new NaxError(`[chat] unknown job ${id}`, "CHAT_JOB_NOT_RUNNING", { stage: "chat" });
    const job: ChatJob = { ...current, cancelRequested: true };
    await writeJobRecord(this.options.outputDir, job);
    this.records.set(id, job);
    if (!this.observedExits.has(id)) {
      this.signal(job.pid, "SIGINT");
      this.armGrace(job);
    }
    this.emit();
    return structuredClone(job);
  }
  async canCancel(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    const error = await this.cancellationError(id);
    return error ? { ok: false, message: error.message } : { ok: true };
  }
  private signal(pid: number, signal: NodeJS.Signals): void {
    try {
      _jobRunnerDeps.kill(pid, signal);
    } catch {
      // Exit may beat either signal; the exit observer or next poll owns finalization.
    }
  }
  private clearGrace(id: string): void {
    const timer = this.graceTimers.get(id);
    if (timer !== undefined) _jobRunnerDeps.clearTimeout(timer);
    this.graceTimers.delete(id);
  }
  private armGrace(job: ChatJob): void {
    this.clearGrace(job.id);
    if (this.disposed || this.records.get(job.id)?.state !== "running") return;
    // Cancellable escalation: terminal transitions and dispose must prevent a late signal.
    this.graceTimers.set(
      job.id,
      _jobRunnerDeps.setTimeout(() => {
        this.graceTimers.delete(job.id);
        if (this.records.get(job.id)?.state === "running" && _jobRunnerDeps.isProcessAlive(job.pid)) {
          this.signal(job.pid, "SIGTERM");
        }
      }, CANCEL_GRACE_MS),
    );
  }
  attach(): Promise<void> {
    this.attachment ??= this.loadRecords();
    return this.attachment;
  }
  /** True when the real cwd is the real repoRoot or inside it; a vanished cwd is not ours to load. */
  private ownsCwd(cwd: string): boolean {
    try {
      return isWithinRoot(realpathSync(cwd), realpathSync(this.options.repoRoot));
    } catch {
      // A cwd that no longer exists cannot be proven contained.
      return false;
    }
  }
  private async loadRecords(): Promise<void> {
    const records = await readJobRecords(this.options.outputDir);
    for (const job of records) {
      if (!this.ownsCwd(job.cwd) || this.records.has(job.id)) continue;
      this.records.set(job.id, job);
      if (job.state === "running" && !_jobRunnerDeps.isProcessAlive(job.pid)) {
        await this.mutate(job.id, () => this.finalizeAttached(job, false));
      }
    }
    this.syncPoll();
    this.emit();
  }
  private async finalizeAttached(job: ChatJob, notify: boolean): Promise<void> {
    this.clearGrace(job.id);
    const disk = (await readJobRecords(this.options.outputDir)).find(
      (record) => record.id === job.id && record.cwd === job.cwd,
    );
    if (disk && disk.state !== "running") {
      this.records.set(job.id, disk);
    } else {
      const outcome = await resolveJobOutcome(job, {}, job.cwd);
      const terminal: ChatJob = { ...job, ...outcome, endedAt: this.options.now().toISOString() };
      await writeJobRecord(this.options.outputDir, terminal);
      this.records.set(job.id, terminal);
      if (notify) this.notices.push(this.notice(terminal));
    }
    this.emit();
  }
  private syncPoll(): void {
    if (
      this.disposed ||
      (this.running().length === 0 && this.pendingTerminals.size === 0 && this.observedExits.size === 0)
    ) {
      if (this.pollTimer !== undefined) _jobRunnerDeps.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
      return;
    }
    if (this.pollTimer !== undefined || this.polling) return;
    // Cancellable UI cadence: dispose and the last terminal transition clear this handle.
    this.pollTimer = _jobRunnerDeps.setTimeout(() => {
      this.pollTimer = undefined;
      this.polling = true;
      void this.poll()
        .finally(() => {
          this.polling = false;
          this.syncPoll();
        })
        .catch((cause) => this.warn(cause));
    }, JOB_POLL_MS);
  }
  private async poll(): Promise<void> {
    for (const [id, code] of this.observedExits) {
      const job = this.records.get(id);
      if (this.disposed) return;
      if (job && !this.mutations.has(id)) {
        await this.mutate(id, () => this.finalize(job, code)).catch((cause) => this.warn(cause));
      }
    }
    for (const terminal of this.pendingTerminals.values()) {
      if (this.disposed) return;
      await this.mutate(terminal.id, () => this.saveTerminal(terminal));
      this.emit();
    }
    for (const job of this.list().filter((record) => record.state === "running")) {
      if (this.disposed) break;
      try {
        if (!this.ownedIds.has(job.id) && !_jobRunnerDeps.isProcessAlive(job.pid)) {
          await this.mutate(job.id, () => this.finalizeAttached(this.records.get(job.id) ?? job, true));
        } else if (isRunJobKind(job.kind)) {
          await this.refreshProgress(job);
        }
      } catch (cause) {
        this.warn(cause);
      }
    }
  }
  private async refreshProgress(job: ChatJob): Promise<void> {
    const metrics = await readRunProgress(job, job.cwd);
    const current = this.records.get(job.id);
    if (this.disposed || current?.state !== "running" || !metrics) return;
    if (
      current.cost === metrics.cost &&
      current.progress?.passed === metrics.progress.passed &&
      current.progress?.total === metrics.progress.total
    )
      return;
    this.records.set(job.id, { ...current, ...metrics });
    this.emit();
  }
  async logTail(id: string, lines = JOB_LOG_TAIL_LINES, opts: LogTailOptions = {}): Promise<string> {
    const job = this.records.get(id);
    if (!job) return "";
    return await readTailLines(job.logPath, lines, opts);
  }
  dispose(): void {
    this.disposed = true;
    for (const id of this.graceTimers.keys()) this.clearGrace(id);
    this.syncPoll();
  }
}

export function createJobRunner(options: JobRunnerOptions): ChatJobs & { stopLaunching(): Promise<void> } {
  return new DetachedJobs(options);
}
