/** The folder a run works in no longer exists, so the run cannot carry on (ADR-0039). */
export class RunFolderMissingError extends Error {
  /** The run's id. */
  readonly id: string;
  /** The absolute path no folder exists at. */
  readonly folder: string;

  /**
   * Build the error for a run whose folder is gone.
   *
   * @param id The run's id.
   * @param folder The absolute path no folder exists at.
   */
  constructor(id: string, folder: string) {
    super(`Folder not found: "${folder}". Run "${id}" can't carry on without it, but you can still end it`);
    this.name = "RunFolderMissingError";
    this.id = id;
    this.folder = folder;
  }
}
