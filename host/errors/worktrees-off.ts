/** A start named a branch in a project whose repo config does not turn worktrees on (ADR-0039). */
export class WorktreesOffError extends Error {
  /** The branch the start named. */
  readonly branch: string;

  /**
   * Build the error for a branch the run could not work on.
   *
   * @param branch The branch the start named.
   */
  constructor(branch: string) {
    super(`Can't run on branch "${branch}" because worktrees are off. Set "worktrees" to true in .harness/config.json, or start without a branch`);
    this.name = "WorktreesOffError";
    this.branch = branch;
  }
}
