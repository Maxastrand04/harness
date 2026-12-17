import type { Host } from "../../host/host.ts";
import type { VersionControl } from "../vc.ts";

/** One minute, in milliseconds. */
const MINUTE = 60_000;

/** How long the module waits for a commit's first check to appear, in milliseconds. */
export const CHECKS_APPEAR_LIMIT = MINUTE;

/** How long the module waits for a commit's checks to finish once they have appeared, in milliseconds. */
export const CHECKS_FINISH_LIMIT = 30 * MINUTE;

/**
 * Make the module that judges GitHub's checks on the current branch's pull
 * request. Put it in the version control table under the name CI validators
 * give it. Its module runs `git` and `gh` in the project root.
 *
 * @param host The host that runs the commands and lets time pass.
 * @returns The GitHub module.
 */
export function githubVersionControl(host: Host): VersionControl {
  throw new Error("Not implemented");
}
