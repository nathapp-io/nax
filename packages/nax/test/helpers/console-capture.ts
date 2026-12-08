/**
 * Capture everything a block of code prints through `console` — every level — so a test can assert
 * that a value never reaches the terminal at all.
 *
 * The SDKs nax drives write their own diagnostics through `console.warn` / `console.error` (the MCP
 * client announces a recoverable OAuth failure that way before it retries), and `nax mcp login`
 * writes its progress and its failure line through `console.log` / `console.error`. A case that only
 * checks the lines nax composes misses the ones it does not, which is exactly where a value echoed
 * back by a server surfaces.
 *
 * Usage:
 *
 * ```ts
 * const lines = await withConsoleCapture(() => pool.listTools("s", workdir));
 * expect(lines.filter((line) => line.includes(secret))).toEqual([]);
 * ```
 */
import { spyOn } from "bun:test";

/** Run `fn`, returning every line it printed while recording. Each line is restored afterwards. */
export async function withConsoleCapture<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const spies = [
    spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
    spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
  ];
  try {
    return { result: await fn(), lines };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
