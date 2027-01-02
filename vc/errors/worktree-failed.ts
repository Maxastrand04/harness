/** Git could not make a worktree. */
export class WorktreeFailedError extends Error {
  /** The branch the worktree was for. */
  readonly branch: string;
  /** What git printed. */
  readonly printed: string;

  /**
   * Build the error for a worktree git refused to make.
   *
   * @param branch The branch the worktree was for.
   * @param printed What git printed.
   */
  constructor(branch: string, printed: string) {
    super(`Could not make a worktree for branch "${branch}": ${printed}`);
    this.name = "WorktreeFailedError";
    this.branch = branch;
    this.printed = printed;
  }
}
