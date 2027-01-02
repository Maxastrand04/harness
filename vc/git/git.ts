import type { Host } from "../../host/host.ts";
import { NO_SUCH_COMMAND, finish } from "../../host/process.ts";
import type { FinishedProcess } from "../../host/process.ts";
import { BranchInUseError } from "../errors/branch-in-use.ts";
import { NoRepoError } from "../errors/no-repo.ts";
import { UnknownBranchError } from "../errors/unknown-branch.ts";
import { WorktreeFailedError } from "../errors/worktree-failed.ts";
import type { Worktree } from "../vc.ts";

/** What `git ls-remote --exit-code` exits with when the remote has no such branch. */
const NOT_ON_REMOTE = 2;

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
  const git: Git = (...args) => finish(host.startProcess("git", args, {}, projectFolder));

  const listed = await git("worktree", "list", "--porcelain");
  if (listed.exitCode === NO_SUCH_COMMAND) throw new WorktreeFailedError(branch, "git is not installed");
  if (listed.exitCode !== 0) throw new NoRepoError(projectFolder);
  const worktrees = parseWorktrees(listed.text);

  // The first worktree git lists is the repo's main one, whose folder names the repo.
  const repo = (worktrees[0]?.folder ?? projectFolder).split("/").pop()?.replace(/\.git$/, "") ?? "";
  const place = `/.harness/worktrees/${repo}/${branch}`;
  const folder = `${(await host.homeFolder()).replace(/\/+$/, "")}${place}`;

  // Only a well-formed ref name reaches the commands below, so what was typed is never an option or a pattern.
  if ((await git("check-ref-format", `refs/heads/${branch}`)).exitCode !== 0) throw new UnknownBranchError(branch);
  const isLocal = (await git("show-ref", "--verify", "--quiet", `refs/heads/${branch}`)).exitCode === 0;
  if (!isLocal) await fetchBranch(git, branch);

  const held = worktrees.find((worktree) => worktree.branch === branch)?.folder;
  if (held !== undefined) {
    // Git lists real paths, which differ from `folder` when the home folder is behind a link.
    if (held !== folder && !held.endsWith(place)) throw new BranchInUseError(branch, held);
    if (await host.folderExists(held)) return { folder, name: branch, undo: async () => {} };
    // The user deleted the folder by hand, and git still holds the branch for it.
    await remove(git, branch, held);
  }

  const added = await git("worktree", "add", folder, branch);
  if (added.exitCode !== 0) {
    // A failing checkout hook leaves the worktree behind.
    const after = parseWorktrees((await git("worktree", "list", "--porcelain")).text);
    const left = after.find((worktree) => worktree.branch === branch);
    if (left !== undefined) await remove(git, branch, left.folder);
    throw new WorktreeFailedError(branch, added.text);
  }
  return { folder, name: branch, undo: () => remove(git, branch, folder) };
}

/** Run `git` in the project folder and wait for it to end. */
type Git = (...args: string[]) => Promise<FinishedProcess>;

/** One folder git has a checkout in. */
interface ListedWorktree {
  readonly folder: string;
  /** The branch checked out there, or `undefined` when it is on none. */
  readonly branch: string | undefined;
}

/** Read what `git worktree list --porcelain` prints: a block of lines per worktree, with an empty line between. */
function parseWorktrees(printed: string): ListedWorktree[] {
  return printed.split("\n\n").flatMap((block) => {
    const lines = block.split("\n");
    const valueOf = (key: string): string | undefined =>
      lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    const folder = valueOf("worktree");
    return folder === undefined ? [] : [{ folder, branch: valueOf("branch")?.replace(/^refs\/heads\//, "") }];
  });
}

/** Make a local branch from the remote's branch of the same name, trying `origin` first. */
async function fetchBranch(git: Git, branch: string): Promise<void> {
  const must = async (...args: string[]): Promise<FinishedProcess> => {
    const done = await git(...args);
    if (done.exitCode !== 0) throw new WorktreeFailedError(branch, done.text);
    return done;
  };
  const remotes = (await must("remote")).text.split("\n").filter((name) => name !== "");
  remotes.sort((a, b) => Number(b === "origin") - Number(a === "origin"));
  for (const remote of remotes) {
    const found = await git("ls-remote", "--exit-code", remote, `refs/heads/${branch}`);
    if (found.exitCode === NOT_ON_REMOTE) continue;
    if (found.exitCode !== 0) throw new WorktreeFailedError(branch, found.text);
    const tracking = `refs/remotes/${remote}/${branch}`;
    await must("fetch", remote, `+refs/heads/${branch}:${tracking}`);
    await must("branch", branch, tracking);
    return;
  }
  throw new UnknownBranchError(branch);
}

/** Take a worktree away, with whatever is in it. The branch stays. */
async function remove(git: Git, branch: string, folder: string): Promise<void> {
  const removed = await git("worktree", "remove", "--force", folder);
  if (removed.exitCode !== 0) throw new WorktreeFailedError(branch, removed.text);
}
