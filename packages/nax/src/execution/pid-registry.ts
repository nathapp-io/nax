/** Track spawned agent PIDs and clean them up on crash without process-group kills. */

import { existsSync } from "node:fs";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { getSafeLogger } from "@/logger";
import type { SpawnResult } from "@/utils/bun-deps";

const PID_REGISTRY_FILE = ".nax-pids";
const PID_TREE_KILL_GRACE_MS = 250;
// PERF-3: hard deadline on each ps/kill subprocess exit. Shutdown latency must
// not scale with wedged subprocesses — a hung `ps` stalls killAll() indefinitely.
const PROC_EXIT_TIMEOUT_MS = 3_000;

export const _pidRegistryDeps = {
  spawn: Bun.spawn as typeof Bun.spawn,
  sleep: Bun.sleep,
  /** Hard deadline per subprocess exit — injectable so tests can use a short value. */
  procExitTimeoutMs: PROC_EXIT_TIMEOUT_MS,
};

interface PidEntry {
  pid: number;
  spawnedAt: string;
  workdir: string;
}

interface ProcessIdentity {
  pid: number;
  parentPid: number;
  startedAt: string;
}

/**
 * PERF-3: read a subprocess to completion with a hard deadline on BOTH the
 * exit and the stdout drain. A wedged ps/kill child must not stall shutdown —
 * on timeout the child is SIGKILLed and an empty result is returned (callers
 * treat exit code -1 as "not found / no output").
 */
function boundedProcRead(proc: SpawnResult, timeoutMs: number): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exitCode: number, stdout: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process may have already exited
      }
      finish(-1, "");
    }, timeoutMs);
    void Promise.all([proc.exited.catch(() => -1), new Response(proc.stdout).text().catch(() => "")]).then(
      ([exitCode, stdout]) => finish(exitCode, stdout),
    );
  });
}

/**
 * PERF-3: await a subprocess exit with a hard deadline. Used for the `kill`
 * subprocesses whose stdout is not read on the success path.
 */
function awaitProcExit(proc: SpawnResult, timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process may have already exited
      }
      resolve(-1);
    }, timeoutMs);
    proc.exited.then(
      (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(-1);
      },
    );
  });
}

export class PidRegistry {
  private readonly workdir: string;
  private readonly pidsFilePath: string;
  private readonly pids: Set<number> = new Set();
  private frozen = false;
  private _writing = false;
  private _pendingWrite = false;
  private writeQueueTail: Promise<void> = Promise.resolve();

  constructor(workdir: string, _platform?: NodeJS.Platform) {
    this.workdir = workdir;
    this.pidsFilePath = `${workdir}/${PID_REGISTRY_FILE}`;
  }

  freeze(): void {
    if (this.frozen) return;
    this.frozen = true;
    getSafeLogger()?.debug("pid-registry", "Registry frozen — new registrations blocked");
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  async register(pid: number): Promise<void> {
    const logger = getSafeLogger();
    if (this.frozen) {
      logger?.warn("pid-registry", `Registration blocked (registry frozen) PID ${pid}`, { pid });
      return;
    }
    this.pids.add(pid);

    try {
      await this.enqueueWrite();
      logger?.debug("pid-registry", `Registered PID ${pid}`, { pid });
    } catch (err) {
      logger?.warn("pid-registry", `Failed to write PID ${pid} to registry`, {
        error: (err as Error).message,
      });
    }
  }

  async unregister(pid: number): Promise<void> {
    const logger = getSafeLogger();
    this.pids.delete(pid);

    try {
      await this.enqueueWrite();
      logger?.debug("pid-registry", `Unregistered PID ${pid}`, { pid });
    } catch (err) {
      logger?.warn("pid-registry", `Failed to unregister PID ${pid}`, {
        error: (err as Error).message,
      });
    }
  }

  async killAll(): Promise<void> {
    const logger = getSafeLogger();
    const pids = Array.from(this.pids);

    if (pids.length === 0) {
      logger?.debug("pid-registry", "No PIDs to kill");
      return;
    }

    logger?.info("pid-registry", `Killing ${pids.length} registered processes`, { pids });

    const killPromises = pids.map((pid) => this.killPidTree(pid));
    await Promise.allSettled(killPromises);

    try {
      this.pids.clear();
      await this.enqueueWrite();
      logger?.info("pid-registry", "All registered PIDs killed and registry cleared");
    } catch (err) {
      logger?.warn("pid-registry", "Failed to clear registry file", {
        error: (err as Error).message,
      });
    }
  }

  async cleanupStale(): Promise<void> {
    const logger = getSafeLogger();

    if (!existsSync(this.pidsFilePath)) {
      logger?.debug("pid-registry", "No stale PIDs file found");
      return;
    }

    try {
      const content = await Bun.file(this.pidsFilePath).text();
      const lines = content
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line) as PidEntry;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is PidEntry => entry !== null);

      if (lines.length === 0) {
        logger?.debug("pid-registry", "No stale PIDs to cleanup");
        await Bun.write(this.pidsFilePath, "");
        return;
      }

      const stalePids = lines.map((entry) => entry.pid);
      logger?.info(
        "pid-registry",
        `Found ${stalePids.length} stale PID entries from previous run; clearing file without signaling (PIDs likely recycled)`,
        { pids: stalePids },
      );

      await Bun.write(this.pidsFilePath, "");
      logger?.info("pid-registry", "Stale PIDs file cleared");
    } catch (err) {
      logger?.warn("pid-registry", "Failed to cleanup stale PIDs", {
        error: (err as Error).message,
      });
    }
  }

  private async killPidTree(rootPid: number): Promise<void> {
    const logger = getSafeLogger();

    if (!Number.isInteger(rootPid) || rootPid <= 1) {
      logger?.warn("pid-registry", `Refusing to signal non-positive or reserved PID ${rootPid}`, { pid: rootPid });
      return;
    }

    const rootIdentity = await this.readProcessIdentity(rootPid);
    if (!rootIdentity) {
      logger?.debug("pid-registry", `PID ${rootPid} not found before tree kill`, { pid: rootPid });
      return;
    }

    const descendants = await this.listDescendantProcesses(rootPid);
    const targets = [...descendants.reverse(), rootIdentity];
    await Promise.allSettled(targets.map((proc) => this.signalIfUnchanged(proc, "TERM")));
    await _pidRegistryDeps.sleep(PID_TREE_KILL_GRACE_MS);
    await Promise.allSettled(targets.map((proc) => this.signalIfUnchanged(proc, "KILL")));
  }

  private async listDescendantProcesses(rootPid: number): Promise<ProcessIdentity[]> {
    const logger = getSafeLogger();
    try {
      // spawn-deadline: boundedProcRead
      const proc = _pidRegistryDeps.spawn(["ps", "-eo", "pid=,ppid=,lstart="], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const { exitCode, stdout } = await boundedProcRead(proc, _pidRegistryDeps.procExitTimeoutMs);
      if (exitCode !== 0) {
        return [];
      }

      const processesByPid = new Map<number, ProcessIdentity>();
      const childrenByParent = new Map<number, number[]>();
      for (const line of stdout.split("\n")) {
        const parsed = this.parsePsTreeLine(line);
        if (!parsed || parsed.pid <= 1 || parsed.parentPid <= 1) continue;
        const { pid, parentPid } = parsed;
        processesByPid.set(pid, parsed);
        const siblings = childrenByParent.get(parentPid) ?? [];
        siblings.push(pid);
        childrenByParent.set(parentPid, siblings);
      }

      const descendants: ProcessIdentity[] = [];
      const queue = [...(childrenByParent.get(rootPid) ?? [])];
      const seen = new Set<number>();
      while (queue.length > 0) {
        const pid = queue.shift();
        if (pid === undefined || seen.has(pid)) continue;
        seen.add(pid);
        const process = processesByPid.get(pid);
        if (process) descendants.push(process);
        queue.push(...(childrenByParent.get(pid) ?? []));
      }
      return descendants;
    } catch (err) {
      logger?.warn("pid-registry", `Failed to inspect descendants for PID ${rootPid}`, {
        pid: rootPid,
        error: (err as Error).message,
      });
      return [];
    }
  }

  private parsePsTreeLine(line: string): ProcessIdentity | null {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) return null;
    const pid = Number.parseInt(match[1], 10);
    const parentPid = Number.parseInt(match[2], 10);
    const startedAt = match[3]?.trim() ?? "";
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid) || startedAt.length === 0) {
      return null;
    }
    return { pid, parentPid, startedAt };
  }

  private async readProcessIdentity(pid: number): Promise<ProcessIdentity | null> {
    const logger = getSafeLogger();
    if (!Number.isInteger(pid) || pid <= 1) return null;

    try {
      // spawn-deadline: boundedProcRead
      const proc = _pidRegistryDeps.spawn(["ps", "-o", "ppid=,lstart=", "-p", String(pid)], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const { exitCode, stdout } = await boundedProcRead(proc, _pidRegistryDeps.procExitTimeoutMs);
      if (exitCode !== 0) {
        return null;
      }
      const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) return null;
      const parentPid = Number.parseInt(match[1], 10);
      const startedAt = match[2]?.trim() ?? "";
      if (!Number.isInteger(parentPid) || startedAt.length === 0) return null;
      return { pid, parentPid, startedAt };
    } catch (err) {
      logger?.warn("pid-registry", `Failed to inspect PID ${pid}`, {
        pid,
        error: (err as Error).message,
      });
      return null;
    }
  }

  private async signalIfUnchanged(proc: ProcessIdentity, signal: "TERM" | "KILL"): Promise<void> {
    const current = await this.readProcessIdentity(proc.pid);
    if (!current) {
      getSafeLogger()?.debug("pid-registry", `PID ${proc.pid} exited before SIG${signal}`, {
        pid: proc.pid,
        signal,
      });
      return;
    }
    // Identity is the pid plus its start time — NOT the parent. A descendant
    // whose parent already exited on SIGTERM is reparented to init (ppid 1),
    // and that is still the same process: it must receive both signals or it
    // outlives the run. Only a changed start time means the pid was reused.
    if (current.startedAt !== proc.startedAt) {
      getSafeLogger()?.warn("pid-registry", `Skipping SIG${signal} for PID ${proc.pid} after identity changed`, {
        pid: proc.pid,
        signal,
        expectedParentPid: proc.parentPid,
        currentParentPid: current.parentPid,
        expectedStartedAt: proc.startedAt,
        currentStartedAt: current.startedAt,
      });
      return;
    }
    await this.signalPid(proc.pid, signal);
  }

  private async signalPid(pid: number, signal: "TERM" | "KILL"): Promise<void> {
    const logger = getSafeLogger();

    if (!Number.isInteger(pid) || pid <= 1) {
      logger?.warn("pid-registry", `Refusing to signal non-positive or reserved PID ${pid}`, { pid });
      return;
    }

    try {
      // Check if process exists first. Note: this is best-effort — there is an
      // inherent TOCTOU between this check and the kill below. The pid<=1 guard
      // and the explicit single-PID (non-group) signaling bound the worst case
      // to "we signal a recycled, unrelated process" rather than "we slaughter
      // an entire process group containing the user's desktop session."
      // spawn-deadline: awaitProcExit
      const checkProc = _pidRegistryDeps.spawn(["kill", "-0", String(pid)], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const checkCode = await awaitProcExit(checkProc, _pidRegistryDeps.procExitTimeoutMs);

      if (checkCode !== 0) {
        logger?.debug("pid-registry", `PID ${pid} not found (already exited)`, { pid });
        return;
      }

      // spawn-deadline: awaitProcExit
      const killProc = _pidRegistryDeps.spawn(["kill", `-${signal}`, String(pid)], {
        stdout: "pipe",
        stderr: "pipe",
      });

      const killCode = await awaitProcExit(killProc, _pidRegistryDeps.procExitTimeoutMs);

      if (killCode === 0) {
        logger?.debug("pid-registry", `Sent SIG${signal} to PID ${pid}`, { pid, signal });
      } else {
        const stderr = await new Response(killProc.stderr).text();
        logger?.warn("pid-registry", `Failed to send SIG${signal} to PID ${pid}`, {
          pid,
          signal,
          exitCode: killCode,
          stderr: stderr.trim(),
        });
      }
    } catch (err) {
      logger?.warn("pid-registry", `Error sending SIG${signal} to PID ${pid}`, {
        pid,
        signal,
        error: (err as Error).message,
      });
    }
  }

  private async writePidsFile(): Promise<void> {
    const entries = Array.from(this.pids).map((pid) => ({
      pid,
      spawnedAt: new Date().toISOString(),
      workdir: this.workdir,
    }));

    const content = entries.map((entry) => JSON.stringify(entry)).join("\n");
    await Bun.write(this.pidsFilePath, content ? `${content}\n` : "");
  }

  getPids(): number[] {
    return Array.from(this.pids);
  }

  /** Returns the current in-memory PID set as an array. */
  snapshot(): number[] {
    return Array.from(this.pids);
  }

  /** Wait for all pending disk writes to complete. */
  async flush(): Promise<void> {
    await this.writeQueueTail;
  }

  /** Read PIDs from disk. Useful for testing consistency between disk and in-memory state. */
  async readPidsFromDisk(): Promise<number[]> {
    try {
      if (!existsSync(this.pidsFilePath)) return [];
      const content = await Bun.file(this.pidsFilePath).text();
      return content
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return (JSON.parse(line) as PidEntry).pid;
          } catch {
            return null;
          }
        })
        .filter((pid): pid is number => pid !== null);
    } catch {
      return [];
    }
  }

  private enqueueWrite(): Promise<void> {
    if (this._writing) {
      // A write is in-flight — coalesce: schedule exactly one follow-up write
      // that will include this caller. The returned promise must include the
      // pending coalesced write so register()/unregister() callers wait for
      // their own PID to land on disk — otherwise a hard kill in the window
      // between caller-return and follow-up-write leaves a live agent PID
      // absent from .nax-pids (RACE-34).
      this._pendingWrite = true;
      // Chain a follow-up so the returned tail waits for both the in-flight
      // write and the one we just queued. enqueueWrite() will run it again
      // (recursively) when _writing clears; the chain we attach here ensures
      // the caller resolves only after that recursion completes.
      return this.writeQueueTail.then(() => this.enqueueWrite());
    }
    this._writing = true;
    this.writeQueueTail = this.writePidsFile()
      .catch((err) => {
        getSafeLogger()?.warn("pid-registry", "Failed to flush PID file — on-disk registry may be stale", {
          error: errorMessage(err),
        });
      })
      .then(async () => {
        this._writing = false;
        if (this._pendingWrite) {
          this._pendingWrite = false;
          await this.enqueueWrite();
        }
      });
    return this.writeQueueTail;
  }
}
