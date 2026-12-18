/** No run with this id is left to end. */
export class NoUnfinishedRunError extends Error {
  /** The id that names no unfinished run. */
  readonly id: string;

  /**
   * Build the error for a run id with nothing to end.
   *
   * @param id The id that names no unfinished run.
   */
  constructor(id: string) {
    super(`No unfinished run "${id}"`);
    this.name = "NoUnfinishedRunError";
    this.id = id;
  }
}
