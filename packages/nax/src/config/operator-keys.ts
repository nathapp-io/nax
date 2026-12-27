/**
 * What an agent's command may do, when the user's own profile decides it.
 *
 * A profile in the nax home is the operator's choice for a run, picked by name. A
 * repository can carry a profile of the same name, which overlays it; the
 * repository must not loosen these settings that way. Each one is kept whole: a
 * partial merge could still widen it. One the global profile does not set stays
 * the project's to set.
 */
type Conf = Record<string, unknown>;

const OPERATOR_KEY_PATHS: ReadonlyArray<readonly string[]> = [
  ["execution", "sandbox"],
  ["execution", "bashApproval"],
  ["execution", "commandSafety"],
  ["execution", "permissionProfile"],
  ["execution", "permissions"],
  ["agent", "acp", "shellSandbox"],
  ["agent", "acp", "codex", "fullMode"],
  ["agent", "acp", "codex", "isolateHome"],
  ["agent", "acp", "gemini", "isolateHome"],
  ["agent", "acp", "opencode", "isolateConfig"],
];

function record(value: unknown): Conf {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Conf) : {};
}

function getPath(conf: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((value, key) => record(value)[key], conf);
}

function withPath(conf: unknown, path: readonly string[], value: unknown): Conf {
  const [key, ...rest] = path as [string, ...string[]];
  const base = record(conf);
  return { ...base, [key]: rest.length === 0 ? value : withPath(base[key], rest, value) };
}

/** Every model `env` in a config: `models.<agent>.<tier>.env`, and `models.<tier>.env` in the older flat form. */
function modelEnvPaths(conf: Conf): string[][] {
  return Object.entries(record(conf.models)).flatMap(([name, entry]) => [
    ["models", name, "env"],
    ...Object.keys(record(entry)).map((tier) => ["models", name, tier, "env"]),
  ]);
}

/** A model's `env` reaches an agent's process, where it beats the launch settings. */
function setsAgentLaunch(global: Conf): boolean {
  return OPERATOR_KEY_PATHS.some((path) => path[0] === "agent" && getPath(global, path) !== undefined);
}

/** The paths that are the operator's in `global`: with a launch setting, its own model `env`s belong to it. */
function operatorPaths(global: Conf): ReadonlyArray<readonly string[]> {
  return setsAgentLaunch(global) ? [...OPERATOR_KEY_PATHS, ...modelEnvPaths(global)] : OPERATOR_KEY_PATHS;
}

/** Only the operator settings `global` sets, in their own places. */
export function pickOperatorKeys(global: Conf): Conf {
  return operatorPaths(global).reduce<Conf>((picked, path) => {
    const value = getPath(global, path);
    return value === undefined ? picked : withPath(picked, path, value);
  }, {});
}

/** `merged` with the operator's own values back in their places, and the names of those that had changed. */
export function restoreOperatorKeys(global: Conf, merged: Conf): { readonly conf: Conf; readonly changed: string[] } {
  const changed = operatorPaths(global).filter((path) => {
    const value = getPath(global, path);
    return value !== undefined && !Bun.deepEquals(value, getPath(merged, path));
  });
  return {
    conf: changed.reduce((conf, path) => withPath(conf, path, getPath(global, path)), merged),
    changed: changed.map((path) => path.join(".")),
  };
}

interface Stripped {
  readonly conf: Conf;
  readonly dropped: readonly string[];
}

/** Remove `keys` from the object at `path`, if it has any of them. */
function withoutKeys(input: Stripped, path: readonly string[], keys: readonly string[]): Stripped {
  const block = record(getPath(input.conf, path));
  const present = keys.filter((key) => block[key] !== undefined);
  if (present.length === 0) return input;
  const kept = Object.fromEntries(Object.entries(block).filter(([key]) => !present.includes(key)));
  return {
    conf: withPath(input.conf, path, kept),
    dropped: [...input.dropped, ...present.map((key) => [...path, key].join("."))],
  };
}

/**
 * The project's profile without the settings that would undo an operator setting from
 * another place: a stage's own `bashApproval` and `allow` list beat or widen the
 * top-level ones, and a model's `env` reaches the agent's process, where it beats the
 * launch settings. All of it goes, not a list of names: `PATH` alone would do. A
 * stage's `deny` and `ask` only narrow, so they stay.
 */
export function stripOperatorBypasses(global: Conf, project: Conf): Stripped {
  const sets = (...path: string[]): boolean => getPath(global, path) !== undefined;
  const start: Stripped = { conf: project, dropped: [] };
  const limitsStages = sets("execution", "bashApproval") || sets("execution", "permissionProfile");
  const stages = limitsStages ? Object.keys(record(getPath(project, ["execution", "permissions"]))) : [];
  const withoutStages = stages.reduce(
    (input, stage) =>
      withoutKeys(input, ["execution", "permissions", stage], ["bashApproval", "allow", "allowedTools"]),
    start,
  );
  if (!setsAgentLaunch(global)) return withoutStages;
  // Every agent's models: a tier an agent does not declare comes from the default agent's entry.
  return modelEnvPaths(project).reduce((input, path) => withoutKeys(input, path.slice(0, -1), ["env"]), withoutStages);
}
