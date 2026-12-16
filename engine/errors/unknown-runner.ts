/** A station names a runner the runner table has no entry for. */
export class UnknownRunnerError extends Error {
  /** The runner name the table lacks. */
  readonly runner: string;

  /**
   * Build the error for a missing runner.
   *
   * @param runner The runner name the table lacks.
   */
  constructor(runner: string) {
    super(`No runner named "${runner}" in the runner table`);
    this.name = "UnknownRunnerError";
    this.runner = runner;
  }
}
