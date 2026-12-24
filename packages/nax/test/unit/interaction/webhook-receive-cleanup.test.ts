import { expect, test } from "bun:test";
import { WebhookReceiveCoordinator } from "@/interaction/plugins/webhook-receive";

function makeCoordinator(startServer: () => Promise<void> = async () => {}): WebhookReceiveCoordinator {
  return new WebhookReceiveCoordinator({
    isDestroyed: () => false,
    startServer,
    registeredRequestIds: new Set(),
    pendingResponses: new Map(),
    receiveCallbacks: new Map(),
    receiveTimers: new Map(),
    clearReceiveTimer: () => {},
  });
}

/** How many ids the coordinator still remembers, in any of its maps. */
const remembered = (coordinator: WebhookReceiveCoordinator): number =>
  Object.values(coordinator).reduce((total, field) => total + (field instanceof Map ? field.size : 0), 0);

test("a cancelled question leaves nothing behind when no receive was pending", () => {
  const coordinator = makeCoordinator();

  for (let index = 0; index < 100; index += 1) coordinator.cancel(`ix-${index}`);

  expect(remembered(coordinator)).toBe(0);
});

test("a receive cancelled during setup is refused, then forgotten", async () => {
  const coordinator = makeCoordinator();
  const first = coordinator.receive("ix-1", 50);
  const second = coordinator.receive("ix-1", 50);
  coordinator.cancel("ix-1");

  await expect(first).resolves.toMatchObject({ respondedBy: "cancelled" });
  await expect(second).resolves.toMatchObject({ respondedBy: "cancelled" });
  expect(remembered(coordinator)).toBe(0);
});

test("a receive asked again after a cancel is not refused by the old one", async () => {
  const coordinator = makeCoordinator();
  const cancelled = coordinator.receive("ix-1", 20);
  coordinator.cancel("ix-1");
  const again = coordinator.receive("ix-1", 20);

  await expect(cancelled).resolves.toMatchObject({ respondedBy: "cancelled" });
  await expect(again).resolves.toMatchObject({ respondedBy: "timeout" });
  expect(remembered(coordinator)).toBe(0);
});

test("a setup that fails is forgotten too", async () => {
  const coordinator = makeCoordinator(async () => {
    throw new Error("port in use");
  });
  const failing = coordinator.receive("ix-1", 20);

  await expect(failing).rejects.toThrow("port in use");
  expect(remembered(coordinator)).toBe(0);
});
