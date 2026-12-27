/**
 * Live: REAL srt on an open network. A socket below a path the policy makes unreadable
 * must not answer a sandboxed command. On macOS any other socket still does; on Linux
 * srt refuses them all.
 * Skipped, with the probe's reason in the title, where no sandbox runs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { realOrRaw } from "#src/internal/realpath";
import { probeSandbox } from "#src/sandbox/index";
import { createSrtBackend } from "#src/sandbox/srt-backend";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

const backend = createSrtBackend({});
const probe = await probeSandbox(backend);
const label = probe.available ? "available" : `SKIPPED: ${probe.reason}`;

function listen(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end("ANSWERED"));
    server.once("error", reject);
    server.listen(path, () => resolve(server));
  });
}

describe.skipIf(!probe.available)(`unix sockets on an open network (${label})`, () => {
  afterAll(() => backend.reset());

  test("an unreadable socket is unreachable, another one answers", async () => {
    // Short names: a unix socket path is limited to about 104 bytes.
    const dir = realOrRaw(makeTempDir("nxs-"));
    mkdirSync(join(dir, "p"));
    const servers = [await listen(join(dir, "p", "s")), await listen(join(dir, "o"))];
    const client = `const s=require("node:net").connect(process.argv[1]);s.on("data",(d)=>console.log(String(d)));s.on("error",()=>console.log("REFUSED"));`;
    const connect = async (path: string): Promise<string> => {
      const argv = await backend.wrap({
        command: `'${process.execPath}' -e '${client}' '${path}'`,
        shell: "/bin/bash",
        policy: { writeRoots: [dir], denyWrite: [], denyRead: [join(dir, "p")], network: {} },
        cwd: dir,
        commandId: path,
      });
      const child = Bun.spawn([...argv], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(child.stdout).text();
      await child.exited;
      backend.commandFinished(path);
      return out.trim();
    };
    try {
      expect(await connect(join(dir, "o"))).toBe(process.platform === "darwin" ? "ANSWERED" : "REFUSED");
      expect(await connect(join(dir, "p", "s"))).toBe("REFUSED");
    } finally {
      for (const server of servers) server.close();
      cleanupTempDir(dir);
    }
  });
});
