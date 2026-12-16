/** A `git` or `gh` command did not succeed. */
export class CommandFailedError extends Error {
  /**
   * Build the error for a failed command.
   *
   * @param command The command's name, such as `gh pr list`.
   * @param firstLine The first line of what it printed, empty when it printed nothing.
   */
  constructor(command: string, firstLine: string) {
    super(`${command} failed: ${firstLine}`);
    this.name = "CommandFailedError";
  }
}
