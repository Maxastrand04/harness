import { openGitWorktree } from "./git/git.ts";
import { githubVersionControl } from "./github/github.ts";
import type { OpenWorktree, VersionControlTable } from "./vc.ts";

/** Every version control module the harness has, for a host to hand to the config loader and the engine. */
export const VERSION_CONTROLS: VersionControlTable = { github: githubVersionControl };

/** How a start gets its worktree, so that code outside `vc/` names no version control tool (ADR-0023). */
export const openWorktree: OpenWorktree = openGitWorktree;
