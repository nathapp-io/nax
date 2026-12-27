import { describe, expect, test } from "bun:test";
import { pinWriteRoots } from "#src/sandbox/write-root-pins";

const wrap = (profile: string, command = "true"): string[] => [
  "/bin/bash",
  "-c",
  `env A='x y' /usr/bin/sandbox-exec -p '${profile}' /bin/bash -c ${command}`,
];

describe("pinWriteRoots", () => {
  test("the rules close the profile", () => {
    const [, , line] = pinWriteRoots(wrap("(version 1)\n(allow file-write*)"), ["/r", "/h/.cache"]);
    expect(line).toContain(
      [
        "(allow file-write*)",
        '(deny file-write-unlink (literal "/r") (literal "/h/.cache"))',
        '(deny file-write-create (require-all (vnode-type SYMLINK) (require-any (literal "/r") (literal "/h/.cache"))))\' /bin/bash -c true',
      ].join("\n"),
    );
  });

  test("a quote in the profile does not end it, and one in a path stays inside it", () => {
    const [, , line] = pinWriteRoots(wrap(`(literal "/h/it'"'"'s")\n(last)`), ["/r/it's"]);
    expect(line).toContain(`(last)\n(deny file-write-unlink (literal "/r/it'"'"'s"))`);
  });

  test("the command is never edited", () => {
    const command = `'/usr/bin/sandbox-exec -p '"'"'x'"'"''`;
    const [, , line] = pinWriteRoots(wrap("(version 1)", command), ["/r"]);
    expect(line?.endsWith(` -c ${command}`)).toBe(true);
    expect(line?.match(/deny file-write-unlink/g)).toHaveLength(1);
  });

  test("no roots, or no Seatbelt profile: unchanged", () => {
    expect(pinWriteRoots(wrap("(version 1)"), [])).toEqual(wrap("(version 1)"));
    expect(pinWriteRoots(["/bin/sh", "-c", "true"], ["/r"])).toEqual(["/bin/sh", "-c", "true"]);
  });

  test("a profile that cannot be found is refused, not run unpinned", () => {
    for (const line of ["/usr/bin/sandbox-exec -f x.sb true", "/usr/bin/sandbox-exec -p 'open"]) {
      expect(() => pinWriteRoots(["/bin/bash", "-c", line], ["/r"])).toThrow("no end");
    }
  });
});
