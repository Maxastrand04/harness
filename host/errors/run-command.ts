/** What the user typed after `/run` can't be read as a state machine and its inputs. */
export class RunCommandError extends Error {
  /** The part that can't be read, as typed. */
  readonly part: string;

  /**
   * Build the error for a `/run` command that can't be read.
   *
   * @param part The part that can't be read, as typed.
   * @param problem What is wrong with it, in words for the user.
   */
  constructor(part: string, problem: string) {
    super(`${problem}: ${part}`);
    this.name = "RunCommandError";
    this.part = part;
  }
}
