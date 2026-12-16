/** A run was started with a value for an input its machine does not declare (ADR-0012). */
export class UnknownInputError extends Error {
  /** The input the machine does not declare. */
  readonly input: string;

  /**
   * Build the error for an undeclared input.
   *
   * @param input The input the machine does not declare.
   */
  constructor(input: string) {
    super(`The state machine declares no input named "${input}"`);
    this.name = "UnknownInputError";
    this.input = input;
  }
}
