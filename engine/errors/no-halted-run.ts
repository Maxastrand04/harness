/** No run with this id is waiting for an answer. */
export class NoHaltedRunError extends Error {
  /** The id that names no halted run. */
  readonly id: string;

  /**
   * Build the error for a run id with nothing to answer.
   *
   * @param id The id that names no halted run.
   */
  constructor(id: string) {
    super(`No run "${id}" is waiting for an answer`);
    this.name = "NoHaltedRunError";
    this.id = id;
  }
}
