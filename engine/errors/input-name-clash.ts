/** A state machine declares two inputs that give the same environment variable (ADR-0025). */
export class InputNameClashError extends Error {
  /** The names that clash, in the order the machine declares them. */
  readonly inputs: readonly string[];
  /** The environment variable they all give. */
  readonly variable: string;

  /**
   * Build the error for input names that give the same environment variable.
   *
   * @param inputs The names that clash, in the order the machine declares them.
   * @param variable The environment variable they all give.
   */
  constructor(inputs: readonly string[], variable: string) {
    super();
    throw new Error("not implemented");
  }
}
