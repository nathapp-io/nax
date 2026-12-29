import { describe, expect, it } from "vitest";
import { createGatewayOutage, DEFAULT_OUTAGE_MS, isConnectFailure } from "../../src/protocols/direct-fallback.ts";

/** An error carrying a `code`, the way Bun and Node report a socket fault. */
function coded(code: string): Error {
  return Object.assign(new Error(`boom: ${code}`), { code });
}

describe("isConnectFailure", () => {
  it.each(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"])(
    "AC-1 returns true for the code %s",
    (code) => {
      expect(isConnectFailure(coded(code))).toBe(true);
    },
  );

  it("AC-2 returns true for a TypeError whose cause carries the code", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: coded("ECONNREFUSED") });
    expect(isConnectFailure(error)).toBe(true);
  });

  it.each(["ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT", "EPROTO"])("AC-3 returns false for the code %s", (code) => {
    expect(isConnectFailure(coded(code))).toBe(false);
  });

  it("AC-3 returns false for an error without a code", () => {
    expect(isConnectFailure(new Error("something else"))).toBe(false);
  });

  it.each([undefined, null, "a string", 42])("returns false for the non-error %p", (value) => {
    expect(isConnectFailure(value)).toBe(false);
  });

  it("follows a cause chain up to 8 links", () => {
    const chain = (links: number): Error => {
      let current: Error = coded("ECONNREFUSED");
      for (let link = 0; link < links; link += 1) current = Object.assign(new Error("wrapped"), { cause: current });
      return current;
    };
    // The outermost error is link 1, so the code sits at link 8 here.
    expect(isConnectFailure(chain(7))).toBe(true);
    expect(isConnectFailure(chain(8))).toBe(false);
  });

  it("never throws on an error whose properties cannot be read", () => {
    const hostile = {
      get code(): string {
        throw new Error("no code for you");
      },
    };
    expect(isConnectFailure(hostile)).toBe(false);
  });
});

describe("createGatewayOutage", () => {
  it("AC-4 keeps the window open for the 60 seconds after a connect failure", () => {
    let clock = 1_000;
    const outage = createGatewayOutage({ now: () => clock });
    outage.unreachable("acme");

    clock = 1_000 + 59_999;
    expect(outage.active()).toBe(true);

    clock = 1_000 + 60_000;
    expect(outage.active()).toBe(false);
  });

  it("AC-4 defaults the window to DEFAULT_OUTAGE_MS", () => {
    expect(DEFAULT_OUTAGE_MS).toBe(60_000);
    let clock = 0;
    const outage = createGatewayOutage({ now: () => clock });
    outage.unreachable("acme");
    clock = DEFAULT_OUTAGE_MS - 1;
    expect(outage.active()).toBe(true);
    clock = DEFAULT_OUTAGE_MS;
    expect(outage.active()).toBe(false);
  });

  it("AC-5 calls onStart once for two failures within one window, and again after it ended", () => {
    const started: string[] = [];
    let clock = 0;
    const outage = createGatewayOutage({ now: () => clock, onStart: (provider) => started.push(provider) });

    outage.unreachable("acme");
    outage.unreachable("acme");
    expect(started).toEqual(["acme"]);

    clock = DEFAULT_OUTAGE_MS;
    outage.unreachable("acme");
    expect(started).toEqual(["acme", "acme"]);
  });

  it("restarts the running window on each connect failure", () => {
    let clock = 0;
    const outage = createGatewayOutage({ now: () => clock });
    outage.unreachable("acme");
    clock = 40_000;
    outage.unreachable("acme");
    clock = 40_000 + 59_999;
    expect(outage.active()).toBe(true);
    clock = 40_000 + 60_000;
    expect(outage.active()).toBe(false);
  });

  it("is not active before any connect failure", () => {
    expect(createGatewayOutage().active()).toBe(false);
  });
});
