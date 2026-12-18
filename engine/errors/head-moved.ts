/**
 * The branch's head commit moved since the run last saw it.
 *
 * @deprecated A run no longer knows any commit (ADR-0007). Remove it with `answerRun`.
 */
export class HeadMovedError extends Error {
  /** The branch whose head moved. */
  readonly branch: string;
  /** The head commit the snapshot holds. */
  readonly expected: string;
  /** The head commit the branch has now. */
  readonly actual: string;

  /**
   * Build the error for a branch whose head no longer matches the snapshot.
   *
   * @param branch The branch whose head moved.
   * @param expected The head commit the snapshot holds.
   * @param actual The head commit the branch has now.
   */
  constructor(branch: string, expected: string, actual: string) {
    super(`Branch "${branch}" head is ${actual}, but the run last saw ${expected}`);
    this.name = "HeadMovedError";
    this.branch = branch;
    this.expected = expected;
    this.actual = actual;
  }
}
