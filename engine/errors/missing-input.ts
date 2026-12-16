/** A run was started without a value for an input its machine requires (ADR-0012). */
export class MissingInputError extends Error {
  /** The required input the run was not given. */
  readonly input: string;

  /**
   * Build the error for a missing required input.
   *
   * @param input The required input the run was not given.
   */
  constructor(input: string) {
    super(`The run needs a value for the required input "${input}"`);
    this.name = "MissingInputError";
    this.input = input;
  }
}
