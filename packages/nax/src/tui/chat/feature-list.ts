/**
 * The repository's features, as the feature picker lists them (US-004).
 *
 * The scan is anchored on the caller's `repoRoot`, never on `process.cwd()`, and reads only the
 * feature tree: one row per directory holding a `spec.md`, newest spec first so the feature
 * being worked on is the row the pointer starts on. Every read is an injected `_deps` member,
 * because a picker's rows are worth asserting without a feature tree on disk.
 */
import { join } from "node:path";
import { featureDir, featuresDir } from "@/config";

/** The most rows the feature picker builds; the Picker's viewport cap is separate. */
export const MAX_FEATURE_PICKER_ROWS = 30;

const SPEC_FILE = "spec.md";
const PRD_FILE = "prd.json";
/** Feature directories holding a spec. The scan's `cwd` is what anchors it, so the pattern is relative. */
const SPEC_GLOB = `*/${SPEC_FILE}`;

/** One feature the picker offers: its directory name, when its spec last changed, and whether it has a PRD. */
export interface FeatureRow {
  readonly name: string;
  /** The spec's modification time as an ISO timestamp, or `""` when it could not be read. */
  readonly specModifiedAt: string;
  readonly hasPrd: boolean;
}

/** The directory a `<features>/<name>/<file>` glob match names, or `""` for a match at the root. */
function matchDir(match: string): string {
  const at = match.lastIndexOf("/");
  return at <= 0 ? "" : match.slice(0, at);
}

export const _featureListDeps = {
  /**
   * The directory names under `featuresRoot` holding a `spec.md`. A tree that does not exist
   * rejects with `ENOENT` — `Bun.Glob.scan` throws it rather than reporting no matches — which
   * is what `listFeatures` reads as "no features yet".
   */
  async specDirs(featuresRoot: string): Promise<readonly string[]> {
    const names = new Set<string>();
    for await (const match of new Bun.Glob(SPEC_GLOB).scan({
      cwd: featuresRoot,
      absolute: false,
      onlyFiles: true,
    })) {
      const name = matchDir(match);
      if (name !== "") names.add(name);
    }
    return [...names];
  },
  /** The spec's modification time in milliseconds, or `undefined` when it cannot be read. */
  async lastModified(path: string): Promise<number | undefined> {
    try {
      return (await Bun.file(path).stat()).mtimeMs;
    } catch {
      // A spec deleted between the scan and this read keeps its row: it sorts last, with no time.
      return undefined;
    }
  },
  /** Whether `path` exists. A path that cannot be read at all is not there. */
  async exists(path: string): Promise<boolean> {
    try {
      return await Bun.file(path).exists();
    } catch {
      // An unreadable parent directory leaves the file unreachable, so its row says spec only.
      return false;
    }
  },
};

/** A feature directory a row can be built for: the name, and the directory its files live in. */
interface Candidate {
  readonly name: string;
  readonly dir: string;
}

/**
 * The scanned names that can be features. `featureDir` rejects a name that could escape the
 * feature tree or is otherwise not a feature id, and one stray directory must not fail the list.
 */
function candidates(repoRoot: string, names: readonly string[]): readonly Candidate[] {
  return names.flatMap((name) => {
    try {
      return [{ name, dir: featureDir(repoRoot, name) }];
    } catch {
      // Not a feature id: no row, and the rest of the list still lists.
      return [];
    }
  });
}

/** A row before it is shaped for drawing: the time is still a number, so ordering can read it. */
interface ScannedRow {
  readonly name: string;
  readonly modifiedMs: number | undefined;
  readonly hasPrd: boolean;
}

/**
 * Newest spec first, ties by name ascending. A row whose spec time could not be read has no
 * place in that order, so it follows every row that has one rather than pretending to be old.
 */
function byRecency(a: ScannedRow, b: ScannedRow): number {
  const left = a.modifiedMs;
  const right = b.modifiedMs;
  if (left !== right) {
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return right - left;
  }
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

/** Whether an error is the filesystem saying a path is not there. */
function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** The repository's features, newest spec first. */
export async function listFeatures(repoRoot: string): Promise<readonly FeatureRow[]> {
  const root = featuresDir(repoRoot);
  let names: readonly string[];
  try {
    names = await _featureListDeps.specDirs(root);
  } catch (error) {
    // A repo with no feature tree yet has no features; anything else is a real read failure.
    if (isMissing(error)) return [];
    throw error;
  }
  const rows = await Promise.all(
    candidates(repoRoot, names).map(
      async (candidate): Promise<ScannedRow> => ({
        name: candidate.name,
        modifiedMs: await _featureListDeps.lastModified(join(candidate.dir, SPEC_FILE)),
        hasPrd: await _featureListDeps.exists(join(candidate.dir, PRD_FILE)),
      }),
    ),
  );
  return rows.sort(byRecency).map((row) => ({
    name: row.name,
    specModifiedAt: row.modifiedMs === undefined ? "" : new Date(row.modifiedMs).toISOString(),
    hasPrd: row.hasPrd,
  }));
}
