/** The run's owner is gone, and no session has taken the run over yet (ADR-0038). */
export class OwnerGoneError extends Error {
  /** The id of the run without an owner. */
  readonly id: string;

  /**
   * Build the error for an action on a run that has to be taken over first.
   *
   * @param id The id of the run without an owner.
   */
  constructor(id: string) {
    super(`The session that owned run "${id}" is gone. Take the run over before acting on it`);
    this.name = "OwnerGoneError";
    this.id = id;
  }
}
