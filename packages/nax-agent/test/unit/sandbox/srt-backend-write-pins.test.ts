/** macOS: the srt backend pins the policy's write roots, and srt's own temp folder. */
import { beforeEach, describe, expect, test } from "bun:test";
import { _srtBackendDeps, createSrtBackend } from "#src/sandbox/srt-backend";
import { withDepsRestore } from "#test/helpers/index";

withDepsRestore(_srtBackendDeps);

const PROFILE = `env /usr/bin/sandbox-exec -p '(version 1)\n; Network\n(allow network*)\n' /bin/sh -c true`;

beforeEach(() => {
  _srtBackendDeps.load = async () => ({
    SandboxManager: {
      initialize: async () => {},
      updateConfig: () => {},
      isSupportedPlatform: () => true,
      wrapWithSandboxArgv: async () => ({ argv: ["/bin/bash", "-c", PROFILE], env: {} }),
      annotateStderrWithSandboxFailures: (_commandId, stderr) => stderr,
      cleanupAfterCommand: () => {},
      reset: async () => {},
    },
  });
  _srtBackendDeps.mkdir = async () => undefined;
  _srtBackendDeps.sweep = async () => undefined;
  _srtBackendDeps.ensureExcludes = async () => {};
  _srtBackendDeps.isLink = async () => false;
});

const wrap = () =>
  createSrtBackend({}).wrap({
    command: "true",
    shell: "/bin/sh",
    policy: { writeRoots: ["/work/root"], denyWrite: [], denyRead: [], network: {} },
    cwd: "/work/root",
    commandId: "c1",
  });

describe("srt backend: write roots stay in place", () => {
  test("darwin: the roots and srt's temp folder are pinned", async () => {
    _srtBackendDeps.platform = () => "darwin";
    expect((await wrap())[2]).toContain(
      '(deny file-write-unlink (literal "/work/root") (literal "/tmp/claude") (literal "/private/tmp/claude"))',
    );
  });

  test("darwin: a link in place of srt's temp folder is refused, and the next wrap tries again", async () => {
    _srtBackendDeps.platform = () => "darwin";
    const links = [true, false];
    _srtBackendDeps.isLink = async () => links.shift() ?? false;
    const backend = createSrtBackend({});
    const request = {
      command: "true",
      shell: "/bin/sh",
      policy: { writeRoots: ["/r"], denyWrite: [], denyRead: [], network: {} },
      cwd: "/r",
      commandId: "c1",
    };
    await expect(backend.wrap(request)).rejects.toThrow("/tmp/claude is a link");
    expect((await backend.wrap(request))[2]).toContain('(literal "/r")');
  });

  test("linux: the command is left as srt built it", async () => {
    _srtBackendDeps.platform = () => "linux";
    expect((await wrap())[2]).toBe(PROFILE);
  });
});
