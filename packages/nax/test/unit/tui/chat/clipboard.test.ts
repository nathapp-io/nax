import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { _clipboardDeps, copyToClipboard, osc52, tmuxFromEnv } from "@/tui/chat/clipboard";

const original = { ..._clipboardDeps };
const write = mock((_text: string): void => {});
const spawnCopy = mock(async (_text: string): Promise<number> => 0);
const spawnTmux = mock(async (_text: string): Promise<number> => 0);
beforeEach(() => {
  write.mockClear();
  spawnCopy.mockClear();
  spawnTmux.mockClear();
  Object.assign(_clipboardDeps, { write, spawnCopy, spawnTmux, platform: "linux", inTmux: () => false });
});
afterEach(() => Object.assign(_clipboardDeps, original));
describe("osc52", () => {
  test("AC-15 encodes hi", () => expect(osc52("hi")).toBe("\u001b]52;c;aGk=\u0007"));
  test("encodes UTF-8", () => expect(osc52("😀")).toBe("\u001b]52;c;8J+YgA==\u0007"));
});
describe("pbcopy wrapper", () => {
  test.each([0, 1])("passes UTF-8 on stdin and returns exit code %i", async (exitCode) => {
    const spawn = mock((_command: string[], _options: Parameters<typeof _clipboardDeps.spawn>[1]) => ({
      exited: Promise.resolve(exitCode),
    }));
    _clipboardDeps.spawn = spawn;
    _clipboardDeps.spawnCopy = original.spawnCopy;
    _clipboardDeps.platform = "darwin";

    await expect(original.spawnCopy("hello 😀")).resolves.toBe(exitCode);
    expect(spawn.mock.calls).toEqual([
      [["pbcopy"], { stdin: new TextEncoder().encode("hello 😀"), stdout: "ignore", stderr: "ignore" }],
    ]);
    await expect(copyToClipboard("hello 😀")).resolves.toBeUndefined();
    expect(write.mock.calls).toEqual([[osc52("hello 😀")]]);
  });
});
describe("copyToClipboard", () => {
  test("AC-16 writes OSC52", async () => {
    await copyToClipboard("hi");
    expect(write.mock.calls).toEqual([[osc52("hi")]]);
  });
  test("AC-17 no linux subprocess", async () => {
    await copyToClipboard("hi");
    expect(spawnCopy).not.toHaveBeenCalled();
  });
  test("AC-18 macOS writes before pbcopy", async () => {
    _clipboardDeps.platform = "darwin";
    _clipboardDeps.spawnCopy = async (text) => {
      expect(write.mock.calls).toEqual([[osc52(text)]]);
      return spawnCopy(text);
    };
    await copyToClipboard("hi");
    expect(spawnCopy.mock.calls).toEqual([["hi"]]);
  });
  test("AC-19 rejected pbcopy resolves", async () => {
    _clipboardDeps.platform = "darwin";
    _clipboardDeps.spawnCopy = async () => {
      throw new Error("unavailable");
    };
    await expect(copyToClipboard("hi")).resolves.toBeUndefined();
    expect(write.mock.calls).toEqual([[osc52("hi")]]);
  });
  test("AC-20 nonzero pbcopy resolves", async () => {
    _clipboardDeps.platform = "darwin";
    _clipboardDeps.spawnCopy = async () => 1;
    await expect(copyToClipboard("hi")).resolves.toBeUndefined();
    expect(write.mock.calls).toEqual([[osc52("hi")]]);
  });
});
describe("inside tmux", () => {
  test("tmux load-buffer -w gets the text on stdin", async () => {
    const spawn = mock((_command: string[], _options: Parameters<typeof _clipboardDeps.spawn>[1]) => ({
      exited: Promise.resolve(0),
    }));
    _clipboardDeps.spawn = spawn;
    await expect(original.spawnTmux("hi 😀")).resolves.toBe(0);
    expect(spawn.mock.calls).toEqual([
      [
        ["tmux", "load-buffer", "-w", "-"],
        { stdin: new TextEncoder().encode("hi 😀"), stdout: "ignore", stderr: "ignore" },
      ],
    ]);
  });
  test("loads the tmux buffer after OSC 52, on any platform", async () => {
    _clipboardDeps.inTmux = () => true;
    _clipboardDeps.spawnTmux = async (text) => {
      expect(write.mock.calls).toEqual([[osc52(text)]]);
      return spawnTmux(text);
    };
    await copyToClipboard("hi");
    expect(spawnTmux.mock.calls).toEqual([["hi"]]);
    expect(spawnCopy).not.toHaveBeenCalled();
  });
  test("macOS inside tmux runs both tmux and pbcopy", async () => {
    Object.assign(_clipboardDeps, { inTmux: () => true, platform: "darwin" });
    await copyToClipboard("hi");
    expect(spawnTmux.mock.calls).toEqual([["hi"]]);
    expect(spawnCopy.mock.calls).toEqual([["hi"]]);
  });
  test("a failing tmux still resolves and pbcopy still runs", async () => {
    Object.assign(_clipboardDeps, { inTmux: () => true, platform: "darwin" });
    _clipboardDeps.spawnTmux = async () => {
      throw new Error("no tmux");
    };
    await expect(copyToClipboard("hi")).resolves.toBeUndefined();
    expect(spawnCopy.mock.calls).toEqual([["hi"]]);
  });
  test("outside tmux no tmux subprocess", async () => {
    await copyToClipboard("hi");
    expect(spawnTmux).not.toHaveBeenCalled();
  });
  test("tmuxFromEnv reads the TMUX variable; empty or absent is not tmux", () => {
    expect(tmuxFromEnv({ TMUX: "/tmp/tmux-501/default,1,0" })).toBe(true);
    expect(tmuxFromEnv({ TMUX: "" })).toBe(false);
    expect(tmuxFromEnv({})).toBe(false);
  });
});
