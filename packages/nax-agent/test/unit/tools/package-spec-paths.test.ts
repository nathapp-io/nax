import { describe, expect, test } from "bun:test";
import { installPathCandidate } from "#src/tools/package-spec-paths";

// US-006: the path candidate carried by one installer argv token. The
// containment check in package-managers.ts runs on this candidate, while the
// error keeps naming the original token.
describe("installPathCandidate", () => {
  test("extracts the value attached to a long flag", () => {
    expect(installPathCandidate("--requirement=/etc/x")).toBe("/etc/x");
  });

  test("extracts the value attached to a two-character short flag", () => {
    expect(installPathCandidate("-r../x")).toBe("../x");
  });

  test("returns undefined for a bare long flag with no value", () => {
    expect(installPathCandidate("--save-dev")).toBeUndefined();
  });

  test("returns undefined for a bare short flag with no value", () => {
    expect(installPathCandidate("-r")).toBeUndefined();
    expect(installPathCandidate("-D")).toBeUndefined();
  });

  test("returns a plain non-flag token unchanged", () => {
    expect(installPathCandidate("left-pad")).toBe("left-pad");
  });

  test("extracts the remainder after a file: specifier scheme", () => {
    expect(installPathCandidate("file:../../x")).toBe("../../x");
    expect(installPathCandidate("file:./vendor/x")).toBe("./vendor/x");
  });

  test("extracts the remainder after link: and portal: schemes", () => {
    expect(installPathCandidate("link:../../../x")).toBe("../../../x");
    expect(installPathCandidate("portal:../x")).toBe("../x");
  });

  test("extracts the remainder after the longer git+file: scheme", () => {
    expect(installPathCandidate("git+file:///etc/x")).toBe("///etc/x");
  });

  test("applies scheme normalization to a long flag's attached value", () => {
    expect(installPathCandidate("--requirement=file:///outside/x")).toBe("///outside/x");
    expect(installPathCandidate("--requirement=FILE:../x")).toBe("../x");
  });

  test("applies scheme normalization to a short flag's attached value", () => {
    expect(installPathCandidate("-rfile:///outside/x")).toBe("///outside/x");
    expect(installPathCandidate("-rfile:../x")).toBe("../x");
  });

  test("matches specifier schemes case-insensitively", () => {
    expect(installPathCandidate("FILE:../x")).toBe("../x");
    expect(installPathCandidate("Link:../y")).toBe("../y");
  });

  test("does not treat the workspace: protocol as a path scheme", () => {
    expect(installPathCandidate("workspace:*")).toBe("workspace:*");
    expect(installPathCandidate("workspace:^1.0")).toBe("workspace:^1.0");
  });
});
