/** A start named no branch in a project whose repo config turns worktrees on (ADR-0039). */
export class MissingBranchError extends Error {
  /**
   * Build the error for a start without a branch.
   */
  constructor() {
    super("Worktrees are on in .harness/config.json, so the run needs a branch");
    this.name = "MissingBranchError";
  }
}
