import type { Host } from "../../host/host.ts";
import type { Worktree } from "../vc.ts";

/**
 * Get the git worktree for a branch, making it under `~/.harness/worktrees/`
 * when there is none yet. Call it at every start in a project with worktrees on.
 * Fetches a branch that exists only on the remote, and never moves a local one
 * (ADR-0040).
 *
 * @param host The host that runs `git` and knows the home folder.
 * @param projectFolder The absolute path of the project folder, which is in the repo.
 * @param branch The branch to check out.
 * @returns The worktree, ready to work in.
 * @throws {NoRepoError} The project folder is in no git repo.
 * @throws {UnknownBranchError} The branch exists neither locally nor on the remote.
 * @throws {BranchInUseError} The branch is checked out in a folder the harness did not make.
 * @throws {WorktreeFailedError} Git could not fetch the branch or make the worktree.
 */
export async function openGitWorktree(host: Host, projectFolder: string, branch: string): Promise<Worktree> {
  throw new Error("Not implemented");
}
