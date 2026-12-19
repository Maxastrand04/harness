import { githubVersionControl } from "./github/github.ts";
import type { VersionControlTable } from "./vc.ts";

/** Every version control module the harness has, for a host to hand to the config loader and the engine. */
export const VERSION_CONTROLS: VersionControlTable = { github: githubVersionControl };
