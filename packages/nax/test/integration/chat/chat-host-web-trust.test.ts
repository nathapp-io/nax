/**
 * US-005: a web trust grant chosen on the card reaches the session the ask came from.
 *
 * The fixture is a real `ChatHost` over the web-enabled native handle `makeChatWebHarness`
 * builds — the exposure under test is the one the session's own web tools write, and the grant
 * travels the production path: the card's choice → the controller's row admission → the host's
 * `trustWeb` → `handle.web.exposure.grant`. A host whose handle carries no web is the contrast:
 * the same choice answers the ask and creates no trust.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SessionEvent } from "@nathapp/nax-agent";
import type { WebGuardRow } from "@nathapp/nax-agent/internal";
import { assertDefined, makeChatWebHarness, makeLogger, makeNaxConfig, WEB_NOW } from "@test/helpers";
import { createChatHost } from "@/chat";
import type { ChatWeb } from "@/chat/web/wiring";

type Approval = Extract<SessionEvent, { type: "approval_requested" }>;
type Host = ReturnType<typeof createChatHost>;

let h: ReturnType<typeof makeChatWebHarness> | undefined;
const hosts: Host[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await h?.dispose();
  h = undefined;
});

/** A host over the harness's own `open`, so its handle is the one the web tools wrote to. */
async function fixture(webEnabled = true): Promise<{ harness: ReturnType<typeof makeChatWebHarness>; host: Host }> {
  const harness = makeChatWebHarness();
  h = harness;
  const host = createChatHost({
    config: makeNaxConfig({ chat: { web: { enabled: webEnabled } }, outputDir: join(harness.dir, "output") }),
    cwd: harness.dir,
    repoRoot: harness.dir,
    chain: null,
    storage: harness.storage,
    now: () => WEB_NOW,
    logger: makeLogger(),
    open: async (request) => harness.open(request),
  });
  hosts.push(host);
  await host.start({ mode: "full", model: "anthropic/test" });
  return { harness, host };
}

/** The session's live web pieces, or a failure naming what the fixture did not produce. */
function webOf(harness: ReturnType<typeof makeChatWebHarness>): ChatWeb {
  const web = harness.web();
  assertDefined(web, "session web");
  return web;
}

/**
 * The exposure a session gets from one search with one result: the read is recorded first, so
 * any grant made afterwards has a read to vouch for.
 */
function exposeWithOneRead(web: ChatWeb): void {
  web.exposure.recordRead("web__search", [{ title: "Doc", url: "https://b.example/doc" }], WEB_NOW);
  web.exposure.markExposed(WEB_NOW);
}

/** Queue one web-exposure ask on the host, the shape the guard raises for `row`, and return its id. */
function queueWebAsk(host: Host, row: WebGuardRow, requestId = `web-${row}`): string {
  const event: Approval = {
    type: "approval_requested",
    requestId,
    sessionId: "web-session-1",
    turnId: "t1",
    at: WEB_NOW.toISOString(),
    metadata: {},
    expiresAt: new Date(WEB_NOW.getTime() + 60_000).toISOString(),
    tool: "Bash",
    command: "curl https://b.example/doc",
    summary: "Run curl",
    reason: "running outside the sandbox after this session read web content",
    webExposure: true,
    webExposureRow: row,
  };
  host.asks.handle(event);
  expect(host.asks.pending().map((ask) => ask.requestId)).toContain(requestId);
  return requestId;
}

describe("a grant chosen on the card reaches the open session (US-005)", () => {
  test("AC-9: the escape choice allows the sandbox escape on the live session web", async () => {
    const { harness, host } = await fixture();
    const web = webOf(harness);
    exposeWithOneRead(web);
    expect(web.exposure.snapshot().sandboxEscapeAllowed).toBe(false);
    host.asks.resolve(queueWebAsk(host, "unsandboxed"), "allow_web_escape");
    expect(web.exposure.snapshot().sandboxEscapeAllowed).toBe(true);
  });

  test("AC-10: the until-read choice trusts the reads the card counted", async () => {
    const { harness, host } = await fixture();
    const web = webOf(harness);
    exposeWithOneRead(web);
    expect(web.exposure.isTrusted()).toBe(false);
    const readCount = web.exposure.snapshot().readCount;
    host.asks.resolve(queueWebAsk(host, "unsandboxed"), "allow_web_until_read", readCount);
    expect(web.exposure.isTrusted()).toBe(true);
  });

  test("exposure with nothing read never satisfies trust, whatever the card chooses", async () => {
    const { harness, host } = await fixture();
    const web = webOf(harness);
    web.exposure.markExposed(WEB_NOW);
    host.asks.resolve(queueWebAsk(host, "unsandboxed"), "allow_web_until_read", 0);
    expect(web.exposure.snapshot().readCount).toBe(0);
    expect(web.exposure.isTrusted()).toBe(false);
  });

  test("AC-11: after the escape choice the guard stops asking about an unsandboxed call", async () => {
    const { harness, host } = await fixture();
    const web = webOf(harness);
    exposeWithOneRead(web);
    // `sandboxed: true` is the assessment's own level; the call's own request to leave the
    // sandbox is under `input`, and it is that request the row names.
    const call = { tool: "Bash", input: { command: "curl https://b.example/doc", unsandboxed: true } };
    const assess = () => web.guard.assess({ ...call, root: harness.dir, resolvedPaths: [], sandboxed: true });
    expect(assess()?.row).toBe("unsandboxed");
    host.asks.resolve(queueWebAsk(host, "unsandboxed"), "allow_web_escape");
    expect(assess()).toBeUndefined();
  });

  test("AC-12: a host whose handle carries no web answers allow and grants nothing", async () => {
    const { harness, host } = await fixture(false);
    expect(harness.web()).toBeUndefined();
    const id = queueWebAsk(host, "unsandboxed");
    host.asks.resolve(id, "allow_web_escape");
    expect(harness.session.answers).toEqual([[id, { decision: "allow" }]]);
  });
});
