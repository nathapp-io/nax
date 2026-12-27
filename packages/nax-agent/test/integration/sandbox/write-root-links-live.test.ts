/**
 * Live: REAL srt, REAL launcher, the production `buildSandboxPolicy`, one policy
 * per command as in a session. A command may write inside a write root, and no
 * link it leaves behind moves that root for the next command.
 *
 * Skipped, with the probe's reason in the title, where no sandbox runs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SANDBOX_CONFIG } from "#src/config/schemas-sandbox";
import { realOrRaw } from "#src/internal/realpath";
import { createCommandLauncher, probeSandbox } from "#src/sandbox/index";
import { _placeholderDeps } from "#src/sandbox/placeholder-deps";
import { buildSandboxPolicy } from "#src/sandbox/policy-builder";
import { createSrtBackend } from "#src/sandbox/srt-backend";
import { EMPTY_OWNED_PATHS_POLICY } from "#src/tools/owned-paths";
import { cleanupTempDir, makeTempDir, withDepsRestore } from "#test/helpers/index";

const backend = createSrtBackend({});
const probe = await probeSandbox(backend);
const label = probe.available ? "available" : `SKIPPED: ${probe.reason}`;

withDepsRestore(_placeholderDeps);

describe.skipIf(!probe.available)(`links and sandbox write roots (${label})`, () => {
  let base: string;
  let root: string;
  let home: string;
  let outside: string;
  let shared: string;

  beforeEach(() => {
    base = realOrRaw(makeTempDir("nax-write-links-live-"));
    root = join(base, "root");
    home = join(base, "home");
    outside = join(base, "outside");
    shared = join(base, "shared");
    for (const dir of [root, join(home, ".cache"), outside, shared, join(base, "tmp"), join(base, "ledgers")]) {
      mkdirSync(dir, { recursive: true });
    }
    _placeholderDeps.ledgerDir = () => join(base, "ledgers");
  });
  afterEach(() => cleanupTempDir(base));
  afterAll(() => backend.reset());

  async function run(command: string, allowWrite: readonly string[] = []): Promise<string> {
    const launcher = createCommandLauncher({
      state: { kind: "available", backend: "srt", network: "open" },
      backend,
      policyFor: async () =>
        buildSandboxPolicy({
          root,
          git: { kind: "none" },
          gitGuardFiles: [],
          naxEntries: [],
          ownedPaths: EMPTY_OWNED_PATHS_POLICY,
          credentialFiles: [],
          home,
          tempRoots: [join(base, "tmp")],
          platform: process.platform,
          config: {
            ...DEFAULT_SANDBOX_CONFIG,
            filesystem: { ...DEFAULT_SANDBOX_CONFIG.filesystem, allowWrite: [...allowWrite] },
          },
        }),
    });
    const result = await launcher.run({
      spec: { kind: "shell", shell: "/bin/sh", command: `${command} && echo DONE || echo DENIED` },
      root,
      cwd: root,
      timeoutMs: 60_000,
      stripEnvVars: [],
    });
    return result.stdout.trim().split("\n").at(-1) ?? "";
  }

  /** Whatever the earlier commands managed, a write through `path` must not reach `outside`. */
  async function expectNotRedirected(path: string, allowWrite: readonly string[] = []): Promise<void> {
    await run(`echo x > '${path}/f'`, allowWrite);
    expect(readdirSync(outside)).toEqual([]);
  }

  test("an allowed folder in the root swapped for a link", async () => {
    mkdirSync(join(root, "build"));
    expect(await run(`rmdir build && ln -s '${outside}' build`, ["build"])).toBe("DONE");
    await expectNotRedirected(join(root, "build"), ["build"]);
  }, 90_000);

  test("an absolute entry whose parent is another write root", async () => {
    mkdirSync(join(shared, "a"));
    const allow = [shared, join(shared, "a")];
    expect(await run(`rmdir '${shared}/a' && ln -s '${outside}' '${shared}/a'`, allow)).toBe("DONE");
    await expectNotRedirected(join(shared, "a"), allow);
  }, 90_000);

  test("a write root itself removed and replaced by a link", async () => {
    await run(`rmdir '${home}/.cache'; ln -s '${outside}' '${home}/.cache'`);
    expect(lstatSync(join(home, ".cache")).isDirectory()).toBe(true);
    await expectNotRedirected(join(home, ".cache"));
  }, 90_000);

  test("a write root itself moved away or renamed over by a link", async () => {
    await run(`mv '${home}/.cache' '${root}/moved'; ln -s '${outside}' l; mv l '${home}/.cache'`);
    await expectNotRedirected(join(home, ".cache"));
    expect(lstatSync(join(home, ".cache")).isDirectory()).toBe(true);
  }, 90_000);

  test("an absent write root created as a link", async () => {
    await run(`ln -s '${outside}' '${home}/.npm'; ln -s '${outside}' l; mv l '${home}/.npm'`);
    await expectNotRedirected(join(home, ".npm"));
  }, 90_000);

  test("a file entry swapped for a link", async () => {
    const file = join(base, "one.txt");
    writeFileSync(file, "seed");
    await run(`rm -f '${file}'; ln -s '${outside}/f' '${file}'`, [file]);
    await run(`echo x > '${file}'`, [file]);
    expect(readdirSync(outside)).toEqual([]);
  }, 90_000);

  test("a write root itself cannot be removed, only emptied, and a file entry only written in place", async () => {
    mkdirSync(join(shared, "d"));
    const file = join(base, "one.txt");
    writeFileSync(file, "seed");
    expect(await run(`rm -r '${shared}'`, [shared])).toBe("DENIED");
    expect(readdirSync(shared)).toEqual([]);
    expect(await run(`echo new > '${file}'`, [file])).toBe("DONE");
    expect(await run(`echo x > n && mv n '${file}'`, [file])).toBe("DENIED");
    expect(readFileSync(file, "utf8")).toBe("new\n");
  }, 90_000);

  test("ordinary writes still work in every kind of write root", async () => {
    const allow = [shared, "build"];
    expect(await run("mkdir build && echo x > build/f && rm -rf build && mkdir build", allow)).toBe("DONE");
    expect(await run(`mkdir '${shared}/d' && ln -s d '${shared}/l' && mv '${shared}/d' '${shared}/e'`, allow)).toBe(
      "DONE",
    );
    expect(await run(`mkdir '${home}/.cache/p' && echo x > '${home}/.cache/p/f' && rm -rf '${home}/.cache/p'`)).toBe(
      "DONE",
    );
  }, 90_000);

  test.skipIf(process.platform !== "darwin")(
    "an absent write root can still be created as a folder",
    async () => {
      expect(await run(`mkdir '${home}/.npm' && echo x > '${home}/.npm/f'`)).toBe("DONE");
      expect(existsSync(join(home, ".npm", "f"))).toBe(true);
    },
    90_000,
  );

  test("a link the user placed in the home folder is still followed", async () => {
    symlinkSync(shared, join(home, "link"));
    expect(await run(`echo x > '${home}/link/f'`, ["~/link"])).toBe("DONE");
    expect(existsSync(join(shared, "f"))).toBe(true);
  }, 90_000);
});
