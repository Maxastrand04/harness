/** A CI validator names a version control module the version control table has no entry for. */
export class UnknownVersionControlError extends Error {
  /** The module name the table lacks. */
  readonly versionControl: string;

  /**
   * Build the error for a missing version control module.
   *
   * @param versionControl The module name the table lacks.
   * @param known The module names the table has.
   */
  constructor(versionControl: string, known: readonly string[]) {
    super(`No version control module named "${versionControl}". The harness has: ${known.join(", ") || "none"}`);
    this.name = "UnknownVersionControlError";
    this.versionControl = versionControl;
  }
}
