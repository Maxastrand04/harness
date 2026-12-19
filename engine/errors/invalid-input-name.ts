/** A state machine declares an input whose name cannot be an environment variable (ADR-0025). */
export class InvalidInputNameError extends Error {
  /** The input's name, as the machine declares it. */
  readonly input: string;

  /**
   * Build the error for an input name that cannot be an environment variable.
   *
   * @param input The input's name, as the machine declares it.
   */
  constructor(input: string) {
    super();
    throw new Error("not implemented");
  }
}
