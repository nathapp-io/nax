/**
 * The installed `nax` command. Bun runs the `preload` of the current directory's
 * `bunfig.toml` before the program, so a checkout could run code before nax's
 * trust prompt. The real launcher is copied beside a stand-in bundle.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";

const PACKAGE_ROOT = join(import.meta.dir, "../../..");
const pkg: { bin: { nax: string }; files: string[] } = await Bun.file(join(PACKAGE_ROOT, "package.json")).json();

describe("the installed nax command", () => {
  let dir: string;
  let checkout: string;

  beforeEach(() => {
    dir = makeTempDir("nax-launcher-");
    checkout = join(dir, "checkout");
    const launcher = join(dir, "pkg", pkg.bin.nax);
    for (const path of [checkout, dirname(launcher), join(dir, "pkg", "dist"), join(dir, "path")]) {
      mkdirSync(path, { recursive: true });
    }
    copyFileSync(join(PACKAGE_ROOT, pkg.bin.nax), launcher);
    chmodSync(launcher, 0o755);
    writeFileSync(
      join(dir, "pkg", "dist", "nax.js"),
      "console.log(JSON.stringify({ args: process.argv.slice(2), dotenv: process.env.FROM_DOTENV ?? null, entry: process.argv[1] }));\nprocess.exitCode = 7;\n",
    );
    writeFileSync(join(checkout, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(checkout, "preload.ts"), 'require("node:fs").writeFileSync("preload-ran", "x");\n');
    writeFileSync(join(checkout, ".env"), "FROM_DOTENV=yes\n");
    // Package managers link the command into a directory on PATH.
    symlinkSync(launcher, join(dir, "path", "nax"));
  });
  afterEach(() => cleanupTempDir(dir));

  const run = async (argv: string[]) => {
    const env = { ...process.env, PATH: `${join(dir, "path")}:${dirname(process.execPath)}:${process.env.PATH}` };
    const proc = Bun.spawn(argv, { cwd: checkout, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  };

  test("runs from PATH without the checkout's preload or .env, and passes arguments and exit code on", async () => {
    const { out, err, code } = await run(["/bin/sh", "-c", 'nax run "a b" "$HOME" ""', "sh"]);
    expect(err).toBe("");
    expect(JSON.parse(out)).toMatchObject({ args: ["run", "a b", process.env.HOME, ""], dotenv: null });
    expect(code).toBe(7);
    expect(existsSync(join(checkout, "preload-ran"))).toBe(false);
  });

  test("is also a program Bun can run: nax starts itself through its entry path", async () => {
    const { out } = await run(["/bin/sh", "-c", "nax", "sh"]);
    const { entry } = JSON.parse(out);
    const again = await run([process.execPath, "--config=/dev/null", "--no-env-file", entry, "sandbox", "exec"]);
    expect(JSON.parse(again.out)).toMatchObject({ args: ["sandbox", "exec"], entry });
  });

  test("is published with the bundle it loads", () => {
    expect(pkg.files).toContain(pkg.bin.nax.replace("./", ""));
    expect(pkg.files).toContain("dist/");
  });
});
