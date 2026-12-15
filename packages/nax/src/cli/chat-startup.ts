/**
 * Who owns the terminal while `nax chat`'s trusted startup composes a session.
 *
 * A trusted startup announces itself on an interactive stderr, latches CTRL-C through a
 * temporary SIGINT handler so a cancelled composition unwinds instead of mounting, and hands
 * the terminal to the renderer at the handoff: the progress line is erased, the startup
 * handler is dropped so the mounted screen receives CTRL-C once, and the chat's logger stops
 * writing to the terminal the screen now draws on (US-001).
 */
import { NaxError } from "@/errors";
import type { MemoryLogger } from "@/memory";

/** The line an interactive trusted startup shows while it discovers and composes. */
export const STARTUP_PROGRESS = "Starting chat · Ctrl+C to cancel";

/** What undoes that line on a terminal: back to column 1, then the whole row cleared. */
export const CLEAR_PROGRESS = "\r\u001b[2K";

/** The shell's conventional exit code for an interrupted startup. */
export const STARTUP_INTERRUPT_EXIT_CODE = 130;

/** The code a cancelled startup unwinds with; never reported as a startup failure. */
export const STARTUP_CANCELLED = "CHAT_STARTUP_CANCELLED";

/** The seams a startup ownership is built from: the terminal's writer, its TTY and its signals. */
export interface StartupDeps {
  readonly stderrIsTTY: () => boolean;
  readonly writeErrRaw: (text: string) => void;
  readonly onSignal: (signal: "SIGINT", handler: () => Promise<void>) => () => void;
  readonly setExitCode: (code: number) => void;
}

export interface StartupOwnership {
  /** True while the chat still owns the terminal: the renderer has not mounted and the command has not ended. */
  readonly ownsTerminal: boolean;
  /** True once a SIGINT has cancelled this startup. */
  readonly cancelled: boolean;
  /** The cancellation as a promise, to race a composition step that must not outlive a CTRL-C. */
  readonly interrupted: Promise<void>;
  /** Show the progress line on an interactive stderr; a redirected stderr gets nothing. */
  announce(): void;
  /** Erase the announced progress line, if one is showing. */
  clear(): void;
  /** Throw the cancellation error when a SIGINT has ended this startup, so the composition unwinds. */
  check(): void;
  /** Hand the terminal over (or give it up): erase the progress line, drop terminal ownership and the SIGINT handler. Idempotent. */
  handoff(): void;
}

/** Whether `error` is the cancellation an interrupted startup unwinds with. */
export function isStartupCancelled(error: unknown): boolean {
  return error instanceof NaxError && error.code === STARTUP_CANCELLED;
}

export function createStartupOwnership(deps: StartupDeps): StartupOwnership {
  let announced = false;
  let cancelled = false;
  let owned = true;
  let remove: (() => void) | undefined;
  const interrupted = Promise.withResolvers<void>();

  const clear = (): void => {
    if (!announced) return;
    announced = false;
    deps.writeErrRaw(CLEAR_PROGRESS);
  };

  const handoff = (): void => {
    owned = false;
    clear();
    remove?.();
    remove = undefined;
  };

  remove = deps.onSignal("SIGINT", async () => {
    // Latched, not acted on: the composition already awaiting discovery unwinds at its next
    // checkpoint, releasing anything it acquired, instead of mounting cancelled work.
    cancelled = true;
    deps.setExitCode(STARTUP_INTERRUPT_EXIT_CODE);
    clear();
    interrupted.resolve();
  });

  return {
    get ownsTerminal() {
      return owned;
    },
    get cancelled() {
      return cancelled;
    },
    interrupted: interrupted.promise,
    announce() {
      if (announced || !owned || !deps.stderrIsTTY()) return;
      announced = true;
      deps.writeErrRaw(STARTUP_PROGRESS);
    },
    clear,
    check() {
      if (!cancelled) return;
      throw new NaxError("[chat] startup cancelled", STARTUP_CANCELLED, { stage: "chat" });
    },
    handoff,
  };
}

/** The logger the chat composes through: the run's logger when the CLI initialized one, else the terminal. */
export interface ChatLogInput {
  readonly initialized: MemoryLogger | null;
  readonly writeErr: (line: string) => void;
  readonly ownership: Pick<StartupOwnership, "ownsTerminal" | "clear">;
}

/**
 * A logger that writes only while the chat still owns the terminal.
 *
 * The chat's diagnostics belong to the terminal it owns during startup. Once the renderer has
 * it, a late optional failure — an ACP offer probe that settles after the screen mounted
 * (US-001) — would be drawn over the frame, so it is dropped rather than written; what the
 * user needs to know about an unavailable agent is reported by `/model`, not on stderr.
 */
export function createChatLogger(input: ChatLogInput): MemoryLogger {
  const write =
    (level: "warn" | "error" | "info" | "debug") =>
    (stage: string, message: string, data?: Record<string, unknown>): void => {
      if (!input.ownership.ownsTerminal) return;
      input.ownership.clear();
      if (input.initialized !== null) {
        input.initialized[level](stage, message, data);
        return;
      }
      input.writeErr(`[${stage}] ${message}`);
    };
  return { warn: write("warn"), error: write("error"), info: write("info"), debug: write("debug") };
}
