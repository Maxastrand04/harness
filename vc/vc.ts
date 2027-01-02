import type { ValidatorHandler, Verdict } from "../engine/handler.ts";
import type { Host } from "../host/host.ts";

/**
 * Make a CI validator's handler from one service's way to judge the checks.
 * Every version control module returns its handler through this, so they all
 * tell a session the same thing before it works.
 *
 * @param judge Judges the CI checks on the project folder's current branch and head commit.
 * @returns The handler, which judges with `judge`.
 */
export function ciHandler(judge: () => Promise<Verdict>): ValidatorHandler {
  return {
    requirement: "Every CI check on your latest commit must pass, so push your commits.",
    commands: [],
    judge,
  };
}

/**
 * Builds a version control module's handler on the host the engine runs in, so
 * the module can run its service's tools. The module's code lives in
 * `vc/<name>/` (ADR-0023).
 */
export type VersionControlFactory = (host: Host) => ValidatorHandler;

/** Every version control module a CI validator may name, keyed by the name it gives in `ci`. */
export type VersionControlTable = Readonly<Record<string, VersionControlFactory>>;

/** A folder of its own for a run, with the run's branch checked out. */
export interface Worktree {
  /** The worktree's absolute path. */
  readonly folder: string;
  /** What the user knows the worktree by, which is its branch. */
  readonly name: string;
  /**
   * Take back what opening the worktree did, for a start that is refused
   * afterwards. Removes a worktree this opening made, and leaves one that
   * existed before as it is.
   *
   * @returns Resolves once the folder is gone, or at once when there is nothing to take back.
   */
  undo(): Promise<void>;
}

/**
 * Get the worktree for a branch, making it when there is none yet. Call it at
 * every start in a project with worktrees on. Fetches a branch that exists only
 * on the remote.
 *
 * @param host The host that runs the version control tool, and knows the home folder worktrees are kept under.
 * @param projectFolder The absolute path of the project folder, which is in the repo.
 * @param branch The branch to check out.
 * @returns The worktree, ready to work in.
 * @throws {NoRepoError} The project folder is in no repo.
 * @throws {UnknownBranchError} The branch exists neither locally nor on the remote.
 * @throws {BranchInUseError} The branch is checked out in a folder the harness did not make.
 * @throws {WorktreeFailedError} The worktree could not be made.
 */
export type OpenWorktree = (host: Host, projectFolder: string, branch: string) => Promise<Worktree>;
