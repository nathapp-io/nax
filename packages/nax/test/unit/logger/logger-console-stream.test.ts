import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Logger } from "@/logger/logger";

describe("logger console stream", () => {
  let out: ReturnType<typeof spyOn<Console, "log">>;
  let err: ReturnType<typeof spyOn<NodeJS.WriteStream, "write">>;

  beforeEach(() => {
    out = spyOn(console, "log").mockImplementation(() => {});
    err = spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    out.mockRestore();
    err.mockRestore();
  });

  test("writes to stdout by default", () => {
    new Logger({ level: "warn", useChalk: false }).warn("stage", "hello");
    expect(out).toHaveBeenCalledTimes(1);
    expect(err).not.toHaveBeenCalled();
  });

  test('consoleStream "stderr" writes one terminated line to stderr and nothing to stdout', () => {
    new Logger({ level: "warn", useChalk: false, consoleStream: "stderr" }).warn("stage", "hello");
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0]?.[0])).toMatch(/\[stage\] hello\n$/);
  });

  test('consoleStream "stderr" keeps the level gate', () => {
    new Logger({ level: "warn", useChalk: false, consoleStream: "stderr" }).info("stage", "hello");
    expect(err).not.toHaveBeenCalled();
  });
});
