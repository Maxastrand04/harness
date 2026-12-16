/** The branch already has a run that has not ended. */
export class RunInProgressError extends Error {
  /** The branch whose run has not ended. */
  readonly branch: string;

  /**
   * Build the error for a branch that is still running or halted.
   *
   * @param branch The branch whose run has not ended.
   */
  constructor(branch: string) {
    super(`Branch "${branch}" already has a run that has not ended`);
    this.name = "RunInProgressError";
    this.branch = branch;
  }
}
