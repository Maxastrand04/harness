/** Another session owns the run, and its process still exists or may exist (ADR-0038). */
export class RunOwnedElsewhereError extends Error {
  /** The id of the run the other session owns. */
  readonly id: string;

  /**
   * Build the error for an action on a run that belongs to another session.
   *
   * @param id The id of the run the other session owns.
   */
  constructor(id: string) {
    super(`Another session owns run "${id}". Act on it in that session`);
    this.name = "RunOwnedElsewhereError";
    this.id = id;
  }
}
