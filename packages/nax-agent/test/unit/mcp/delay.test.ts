import { describe, expect, test } from "bun:test";
import { cancellableDelay } from "#src/mcp/delay";

describe("cancellableDelay", () => {
  test("resolves after the delay when no signal is given", async () => {
    await expect(cancellableDelay(1)).resolves.toBeUndefined();
  });

  test("resolves after the delay when the signal never aborts", async () => {
    await expect(cancellableDelay(1, new AbortController().signal)).resolves.toBeUndefined();
  });

  test("rejects at once with the reason when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped early"));
    await expect(cancellableDelay(60_000, controller.signal)).rejects.toThrow("stopped early");
  });

  test("rejects with the abort reason when aborted mid-wait", async () => {
    const controller = new AbortController();
    const waiting = cancellableDelay(60_000, controller.signal);
    controller.abort(new Error("cut short"));
    await expect(waiting).rejects.toThrow("cut short");
  });
});
