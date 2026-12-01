/**
 * The host a git remote URL names, and the hosts `git remote -v` lists. A host embedding a web
 * session adds these hosts to what an exposed session's sandbox may still reach, so a build that
 * may reach the registries may also reach the repository's own git host.
 */
import { describe, expect, test } from "bun:test";
import { gitRemoteHostsOf, remoteUrlHost } from "#src/web/remote-hosts";

describe("remoteUrlHost", () => {
  test.each([
    ["https://GitHub.com/a/b.git", "github.com"],
    ["git@gitlab.example.com:g/r.git", "gitlab.example.com"],
    ["ssh://git@host.io:2222/r", "host.io"],
    ["https://git.example:8443/o/r.git", "git.example"],
  ])("%s names %s", (url, host) => {
    expect(remoteUrlHost(url)).toBe(host);
  });

  test.each([["file:///tmp/r"], ["/local/path"], ["../r.git"], ["host:"], ["not a url ::"], [""]])(
    "%s names no host",
    (url) => {
      expect(remoteUrlHost(url)).toBeNull();
    },
  );
});

describe("gitRemoteHostsOf", () => {
  test("AC-1: an https remote and an SCP-style remote resolve to their hosts", () => {
    expect(
      gitRemoteHostsOf(`origin\thttps://github.com/o/r.git (fetch)\nup\tgit@gitlab.example.com:o/r.git (push)\n`),
    ).toEqual(["github.com", "gitlab.example.com"]);
  });

  test("AC-2: an ssh URL keeps its host and drops its port", () => {
    expect(gitRemoteHostsOf("origin\tssh://git@host.example:2222/o/r.git (fetch)\n")).toEqual(["host.example"]);
  });

  test("the same host reached by two remotes is listed once", () => {
    expect(
      gitRemoteHostsOf(`origin\thttps://github.com/o/r.git (fetch)\norigin\thttps://github.com/o/r.git (push)\n`),
    ).toEqual(["github.com"]);
  });

  test("hosts are compared lowercased, and reported lowercased", () => {
    expect(
      gitRemoteHostsOf(`origin\thttps://GitHub.com/o/r.git (fetch)\nup\tgit@github.com:o/r2.git (push)\n`),
    ).toEqual(["github.com"]);
  });

  test("a local path or a file:// remote names no host", () => {
    expect(
      gitRemoteHostsOf(`local\t/srv/git/r.git (fetch)\nfile\tfile:///srv/git/r.git (push)\nnone\t../r.git (push)\n`),
    ).toEqual([]);
  });

  test("a URL with a port keeps the host without the port", () => {
    expect(gitRemoteHostsOf("origin\thttps://git.example:8443/o/r.git (fetch)\n")).toEqual(["git.example"]);
  });

  test("empty output lists no hosts", () => {
    expect(gitRemoteHostsOf("")).toEqual([]);
  });

  test("a line with no URL field is skipped", () => {
    expect(gitRemoteHostsOf("origin\n")).toEqual([]);
  });
});
