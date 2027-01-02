/** The branch a worktree was asked for is checked out in a folder the harness did not make (ADR-0040). */
export class BranchInUseError extends Error {
  /** The branch that is in use. */
  readonly branch: string;
  /** The absolute path of the folder it is checked out in. */
  readonly folder: string;

  /**
   * Build the error for a branch another folder holds.
   *
   * @param branch The branch that is in use.
   * @param folder The absolute path of the folder it is checked out in.
   */
  constructor(branch: string, folder: string) {
    super(`Branch "${branch}" is already checked out in "${folder}"`);
    this.name = "BranchInUseError";
    this.branch = branch;
    this.folder = folder;
  }
}
