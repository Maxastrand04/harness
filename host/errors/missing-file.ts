/** A file the host was asked to read does not exist. */
export class MissingFileError extends Error {
  /** The path no file exists at. */
  readonly path: string;

  /**
   * Build the error for a missing file.
   *
   * @param path The path no file exists at.
   */
  constructor(path: string) {
    super(`No file at "${path}"`);
    this.name = "MissingFileError";
    this.path = path;
  }
}
