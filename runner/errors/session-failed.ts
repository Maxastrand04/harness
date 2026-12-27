/** A runner has no session to go on with, because it could not start or resume one. */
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
