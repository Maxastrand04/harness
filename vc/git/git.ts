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

  const listed = await listWorktrees(git);
  if (listed.exitCode === NO_SUCH_COMMAND) throw new WorktreeFailedError(branch, "git is not installed");
  if (listed.exitCode !== 0) throw new NoRepoError(projectFolder);
  const worktrees = parseWorktrees(listed.text);

  const place = `/.harness/worktrees/${repoName(worktrees, projectFolder)}/${branch}`;
  const folder = `${(await host.homeFolder()).replace(/\/+$/, "")}${place}`;

  await requireLocalBranch(git, branch);

  const held = folderHolding(branch, worktrees);
  if (held !== undefined) {
    if (!isHarnessFolder(held, place)) throw new BranchInUseError(branch, held);
    if (await host.folderExists(held)) return { folder, name: branch, undo: async () => {} };
    await remove(git, branch, held);
  }

  await add(git, branch, folder);
  return { folder, name: branch, undo: () => remove(git, branch, folder) };
}

/** Run `git` in the project folder and wait for it to end. */
type Git = (...args: string[]) => Promise<FinishedProcess>;

/** Ask git for every worktree of the repo, for `parseWorktrees` to read. */
function listWorktrees(git: Git): Promise<FinishedProcess> {
  return git("worktree", "list", "--porcelain");
}

/** What the repo is called, which is the folder name of its main worktree. Git lists that one first. */
function repoName([main]: readonly ListedWorktree[], projectFolder: string): string {
  return (main?.folder ?? projectFolder).split("/").pop()?.replace(/\.git$/, "") ?? "";
}

/** The folder a branch is checked out in, or `undefined` when none has it. */
function folderHolding(branch: string, worktrees: readonly ListedWorktree[]): string | undefined {
  return worktrees.find((worktree) => worktree.branch === branch)?.folder;
}

/**
 * Whether a folder git lists is the harness's own, at `place` under the home
 * folder. Git lists real paths, which start differently when the home folder is
 * behind a link, so only the end is compared.
 */
function isHarnessFolder(listed: string, place: string): boolean {
  return listed.endsWith(place);
}

/** A branch's full name in the repo that has it, here or on a remote. */
function branchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

/** Make sure the branch exists locally, fetching one that is only on the remote (ADR-0042). */
async function requireLocalBranch(git: Git, branch: string): Promise<void> {
  const ref = branchRef(branch);
  if ((await git("check-ref-format", ref)).exitCode !== 0) throw new UnknownBranchError(branch);
  const isLocal = (await git("show-ref", "--verify", "--quiet", ref)).exitCode === 0;
  if (!isLocal) await fetchBranch(git, branch);
}

/** Make the worktree. Takes away what git leaves behind when it fails, such as after a failing checkout hook. */
async function add(git: Git, branch: string, folder: string): Promise<void> {
  const added = await git("worktree", "add", folder, branch);
  if (added.exitCode === 0) return;
  const left = folderHolding(branch, parseWorktrees((await listWorktrees(git)).text));
  if (left !== undefined) await remove(git, branch, left);
  throw new WorktreeFailedError(branch, added.text);
}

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
    const found = await git("ls-remote", "--exit-code", remote, branchRef(branch));
    if (found.exitCode === NOT_ON_REMOTE) continue;
    if (found.exitCode !== 0) throw new WorktreeFailedError(branch, found.text);
    const tracking = `refs/remotes/${remote}/${branch}`;
    await must("fetch", remote, `+${branchRef(branch)}:${tracking}`);
    await must("branch", branch, tracking);
    return;
  }
  throw new UnknownBranchError(branch);
}

/** Take a worktree away, with whatever is in it, also when the user deleted its folder by hand. The branch stays. */
async function remove(git: Git, branch: string, folder: string): Promise<void> {
  const removed = await git("worktree", "remove", "--force", folder);
  if (removed.exitCode !== 0) throw new WorktreeFailedError(branch, removed.text);
}
