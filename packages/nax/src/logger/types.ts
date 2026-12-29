/**
 * Log level type — ordered from most to least severe
 */
export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

/**
 * Structured log entry format
 */
export interface LogEntry {
  /** ISO timestamp when log was created */
  timestamp: string;
  /** Severity level */
  level: LogLevel;
  /** Pipeline stage or module name */
  stage: string;
  /** Optional story identifier for context */
  storyId?: string;
  /**
   * Optional session role for parallel review log correlation.
   * Set to "reviewer-semantic" or "reviewer-adversarial" on review-stage log entries
   * so parallel sessions can be attributed in JSONL output without ambiguity.
   */
  sessionRole?: string;
  /** Human-readable message */
  message: string;
  /** Optional structured metadata */
  data?: Record<string, unknown>;
}

/**
 * Logger initialization options
 */
export interface LoggerOptions {
  /** Minimum log level for console output (file gets all levels) */
  level: LogLevel;
  /** Optional path to JSONL log file */
  filePath?: string;
  /** Whether to use chalk for console formatting (default: true) */
  useChalk?: boolean;
  /** Formatter verbosity mode for console output (default: uses formatConsole) */
  formatterMode?: "quiet" | "normal" | "verbose" | "json";
  /** Non-interactive run. Retained for callers; console visibility is decided by `suppressConsole`. */
  headless?: boolean;
  /**
   * Suppress all console output (file-only logging). Set true only when another
   * renderer owns the terminal (the chat TUI) — a `nax run` is always headless and
   * always leaves console output on.
   */
  suppressConsole?: boolean;
  /** Where console output goes (default: stdout). "stderr" is for a command whose stdout is its result. */
  consoleStream?: "stdout" | "stderr";
}

/**
 * A consumer of redacted log entries — invoked once per log call after secret
 * redaction, immediately before console/file sinks.
 */
export type LogSink = (entry: LogEntry) => void;

/**
 * Story-scoped logger that auto-injects storyId into all log calls
 */
export interface StoryLogger {
  error(stage: string, message: string, data?: Record<string, unknown>): void;
  warn(stage: string, message: string, data?: Record<string, unknown>): void;
  info(stage: string, message: string, data?: Record<string, unknown>): void;
  debug(stage: string, message: string, data?: Record<string, unknown>): void;
}
