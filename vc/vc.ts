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
