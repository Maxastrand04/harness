/** The project folder has no current branch, so there is no work whose checks can be judged. */
export class NoBranchError extends Error {
  /**
   * Build the error for a folder with no current branch.
   *
   * @param problem Why there is none, such as a detached HEAD or a folder that is not a git repo.
   */
  constructor(problem: string) {
    super(`No current branch to judge: ${problem}`);
    this.name = "NoBranchError";
  }
}
