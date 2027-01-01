/**
 * The untracked files that appeared while no implementer turn was running (nax#3298): what a gate or
 * the baseline test run left behind. Run-scoped, because a story inherits the tree of the one before
 * it and the run-end commit follows them all. `src/workflow/stray-files.ts` holds the rules.
 */
export interface StrayFiles {
  /**
   * The untracked paths at the end of the last turn. Empty before the first one: a run starts from a
   * clean tree. `undefined` when that tree could not be read, so nothing new can be told apart.
   */
  atTurnEnd: ReadonlySet<string> | undefined;
  /** Each stray path with the print it had when no turn was running. */
  found: ReadonlyMap<string, string>;
}

export function createStrayFiles(): StrayFiles {
  return { atTurnEnd: new Set(), found: new Map() };
}

/** Files nax itself made for the change, such as the lockfile of a new package, are work and never strays. */
export function keepAsWork(state: StrayFiles, paths: readonly string[]): void {
  state.atTurnEnd = state.atTurnEnd && new Set([...state.atTurnEnd, ...paths]);
}
