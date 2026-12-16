/** A station names a validator the state machine does not define. */
export class UnknownValidatorError extends Error {
  /** The validator name the machine lacks. */
  readonly validator: string;

  /**
   * Build the error for a missing validator.
   *
   * @param validator The validator name the machine lacks.
   */
  constructor(validator: string) {
    super(`No validator named "${validator}" in the state machine`);
    this.name = "UnknownValidatorError";
    this.validator = validator;
  }
}
