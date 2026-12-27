import { describe, expect, test } from "bun:test";
import { denyUnixSockets } from "#src/sandbox/unix-socket-denies";

const PROFILE_HEAD = "(version 1)\n(deny default)\n\n; Network\n";
const wrap = (network: string, command = "true"): string[] => [
  "/bin/bash",
  "-c",
  `env A=1 /usr/bin/sandbox-exec -p '${PROFILE_HEAD}${network}\n\n; File read\n(allow file-read*)' /bin/bash -c ${command}`,
];

describe("denyUnixSockets", () => {
  test("an open network gets one deny per unreadable path, straight after the network rule", () => {
    const [, , line] = denyUnixSockets(wrap("(allow network*)"), ["/h/.ssh", "/run/agent.sock"]);
    expect(line).toContain(
      [
        "(allow network*)",
        '(deny network-outbound (remote unix-socket (subpath "/h/.ssh")))',
        '(deny network-outbound (remote unix-socket (subpath "/run/agent.sock")))',
        "",
      ].join("\n"),
    );
  });

  test("a quote in a path cannot leave the profile argument", () => {
    const [, , line] = denyUnixSockets(wrap("(allow network*)"), ["/h/it's"]);
    expect(line).toContain(`(subpath "/h/it'"'"'s")`);
  });

  test("only the profile is edited, never the same text in the command", () => {
    const command = `'; Network\n(allow network*)\n'`;
    const [, , line] = denyUnixSockets(wrap("(allow network*)", command), ["/h/.ssh"]);
    expect(line?.endsWith(command)).toBe(true);
    expect(line?.match(/deny network-outbound/g)).toHaveLength(1);
  });

  test("a restricted network already refuses every socket: unchanged", () => {
    const argv = wrap('(allow network-outbound (remote ip "localhost:3128"))');
    expect(denyUnixSockets(argv, ["/h/.ssh"])).toEqual(argv);
  });

  test("nothing unreadable, or no Seatbelt profile: unchanged", () => {
    expect(denyUnixSockets(wrap("(allow network*)"), [])).toEqual(wrap("(allow network*)"));
    expect(denyUnixSockets(["/bin/sh", "-c", "true"], ["/h/.ssh"])).toEqual(["/bin/sh", "-c", "true"]);
  });

  test("a profile without the network section is refused, not run unprotected", () => {
    const argv = ["/bin/bash", "-c", "env /usr/bin/sandbox-exec -p '(version 2)' /bin/bash -c true"];
    expect(() => denyUnixSockets(argv, ["/h/.ssh"])).toThrow("network section");
  });
});
