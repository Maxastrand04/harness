/** The branch has no run waiting for an answer. */
export class NoHaltedRunError extends Error {
  /** The branch with no halted run. */
  readonly branch: string;

  /**
   * Build the error for a branch with nothing to answer.
   *
   * @param branch The branch with no halted run.
   */
  constructor(branch: string) {
    super(`Branch "${branch}" has no run waiting for an answer`);
    this.name = "NoHaltedRunError";
    this.branch = branch;
  }
}
