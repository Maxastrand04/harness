/** No run with this id is waiting for a retry. */
export class NoPausedRunError extends Error {
  /** The id that names no paused run. */
  readonly id: string;

  /**
   * Build the error for a run id with nothing to retry.
   *
   * @param id The id that names no paused run.
   */
  constructor(id: string) {
    super(`No run "${id}" is paused on a problem`);
    this.name = "NoPausedRunError";
    this.id = id;
  }
}
