/** The project folder already has a run that has not ended. */
export class RunInProgressError extends Error {
  /** The id of the run that has not ended. */
  readonly id: string;

  /**
   * Build the error for a folder whose run is still running, halted or paused.
   *
   * @param id The id of the run that has not ended.
   */
  constructor(id: string) {
    super(`Run "${id}" in this project folder has not ended`);
    this.name = "RunInProgressError";
    this.id = id;
  }
}
