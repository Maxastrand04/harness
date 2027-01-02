/** The project folder is in no git repo, so no worktree can be made from it. */
export class NoRepoError extends Error {
  /** The project folder's absolute path. */
  readonly folder: string;

  /**
   * Build the error for a folder without git.
   *
   * @param folder The project folder's absolute path.
   */
  constructor(folder: string) {
    super(`No git repo at "${folder}", so no worktree can be made`);
    this.name = "NoRepoError";
    this.folder = folder;
  }
}
