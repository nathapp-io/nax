import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { webhookInternals } from "@test/helpers";
import { WebhookInteractionPlugin } from "@/interaction/plugins/webhook";

const SECRET = "webhook-test-secret";
const REQUEST_ID = "ix-supersede-test";

function signedBody(value: string): { body: string; signature: string } {
  const body = JSON.stringify({
    requestId: REQUEST_ID,
    action: "input",
    value,
    respondedBy: "test-callback",
    respondedAt: Date.now(),
  });
  const signature = createHmac("sha256", SECRET).update(body).digest("hex");
  return { body, signature };
}

describe("webhook receive superseding", () => {
  let plugin: WebhookInteractionPlugin | undefined;

  afterEach(async () => {
    await plugin?.destroy();
    plugin = undefined;
  });

  test("AC-14: the first receive resolves as superseded", async () => {
    plugin = new WebhookInteractionPlugin();
    await plugin.init({ url: "http://127.0.0.1:1/hook", secret: SECRET });
    const first = plugin.receive(REQUEST_ID, 5_000);
    const second = plugin.receive(REQUEST_ID, 5_000);

    await expect(first).resolves.toMatchObject({ respondedBy: "superseded" });
    await plugin.destroy();
    await expect(second).resolves.toMatchObject({ respondedBy: "destroyed" });
  });

  test("AC-15: a signed callback for one id resolves its second receive", async () => {
    plugin = new WebhookInteractionPlugin();
    await plugin.init({ url: "http://127.0.0.1:1/hook", secret: SECRET });
    const first = plugin.receive(REQUEST_ID, 5_000);
    const second = plugin.receive(REQUEST_ID, 5_000);
    await expect(first).resolves.toMatchObject({ respondedBy: "superseded" });
    const port = plugin.callbackServerPort;
    expect(port).not.toBeNull();
    const { body, signature } = signedBody("second-answer");

    const callback = await fetch(`http://127.0.0.1:${port}/nax/interact/${REQUEST_ID}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Nax-Signature": signature },
      body,
    });

    expect(callback.status).toBe(200);
    await expect(second).resolves.toMatchObject({ value: "second-answer", respondedBy: "test-callback" });
  });

  test("B2: a cancel while the receive setup is pending leaves the id unregistered", async () => {
    // The setup awaits a queued predecessor and the callback server, so `cancel` runs while
    // it is still pending. Registering the id after that put the abandoned question back on
    // the map and accepted an answer for a turn that had already ended.
    plugin = new WebhookInteractionPlugin();
    await plugin.init({ url: "http://127.0.0.1:1/hook", secret: SECRET });
    const pending = plugin.receive(REQUEST_ID, 200);
    await plugin.cancel(REQUEST_ID);

    // With the bug the setup registers after the cancel and the promise waits out its
    // timeout, so this resolves as "timeout" and the id is on the map.
    await expect(pending).resolves.toMatchObject({ respondedBy: "cancelled" });
    expect(webhookInternals(plugin).registeredRequestIds.has(REQUEST_ID)).toBe(false);
  });
});
