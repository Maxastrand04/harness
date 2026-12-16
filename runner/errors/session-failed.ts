/** A runner's session failed in a way no answer can resume, so the run has to end. */
export class SessionFailedError extends Error {
  /** What the runner's CLI printed, empty when it printed nothing. */
  readonly printed: string;

  /**
   * Build the error for a session that cannot go on.
   *
   * @param problem What went wrong, such as the CLI rejecting a model, naming that model.
   * @param printed What the runner's CLI printed, empty when it printed nothing.
   */
  constructor(problem: string, printed: string) {
    super(printed === "" ? problem : `${problem}: ${printed}`);
    this.name = "SessionFailedError";
    this.printed = printed;
  }
}
