/** The branch a worktree was asked for exists neither locally nor on the remote. */
export class UnknownBranchError extends Error {
  /** The branch that was not found. */
  readonly branch: string;

  /**
   * Build the error for a branch that exists nowhere.
   *
   * @param branch The branch that was not found.
   */
  constructor(branch: string) {
    super(`No branch "${branch}" exists locally or on the remote`);
    this.name = "UnknownBranchError";
    this.branch = branch;
  }
}
