/**
 * nax#2500: nax's sandbox policy as the Claude Agent SDK `sandbox` session option
 * (SDK 0.3.286 SandboxSettings; claude-agent-acp 0.85.1 passes it through and
 * rebuilds the session when it changes). Same srt engine as nax's own launcher.
 * Network: nax's absent allow-list means open, so no `network` key is sent and the
 * permission layer answers Claude's network requests (permissions.ts) — unless
 * the policy carries the loopback grant alone (#2538), which still needs sending.
 */
import { join } from "node:path";
import type { SandboxNetworkPolicy, SandboxPolicy } from "@nathapp/nax-agent";

/**
 * macOS: a name under each write root that no command may create. srt then also
 * refuses to remove, rename or create the folders above it, the root included, so a
 * command cannot put a link in a root's place. nax's own launcher pins its roots in
 * the profile (nax-agent, write-root-pins.ts); Claude builds its own profile. An
 * absent root cannot be created this way, as on Linux.
 */
const ROOT_PIN = ".nax-sandbox-root";

export const _claudeSandboxDeps = { platform: (): NodeJS.Platform => process.platform };

function rootPins(writeRoots: readonly string[]): string[] {
  return _claudeSandboxDeps.platform() === "darwin" ? writeRoots.map((root) => join(root, ROOT_PIN)) : [];
}

/**
 * nax#2538: the SDK's `network` option, sent when the policy says anything about
 * the network. An all-empty policy keeps today's behaviour: no key at all, which
 * is what "open, decided by the permission layer" means to this SDK.
 */
function networkOption(network: SandboxNetworkPolicy): Record<string, unknown> {
  if (network.allowedDomains === undefined && network.allowLocalBinding === undefined) return {};
  return {
    network: {
      ...(network.allowedDomains === undefined ? {} : { allowedDomains: [...network.allowedDomains] }),
      ...(network.allowLocalBinding === undefined ? {} : { allowLocalBinding: network.allowLocalBinding }),
    },
  };
}

export function claudeSandboxOptions(policy: SandboxPolicy): Readonly<Record<string, unknown>> {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    filesystem: {
      allowWrite: [...policy.writeRoots],
      denyWrite: [...policy.denyWrite, ...rootPins(policy.writeRoots)],
      denyRead: [...policy.denyRead],
    },
    ...networkOption(policy.network),
  };
}
