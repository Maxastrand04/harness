/** The host could not tell which process it runs in, so its session can own no run (ADR-0038). */
export class UnidentifiedSessionError extends Error {
  /** Why the process could not be identified. */
  readonly reason: string;

  /**
   * Build the error for a session that cannot be named as an owner.
   *
   * @param reason Why the process could not be identified, such as what the command that looked printed.
   */
  constructor(reason: string) {
    super(`This session can't own a run, because its process could not be identified: ${reason}`);
    this.name = "UnidentifiedSessionError";
    this.reason = reason;
  }
}
