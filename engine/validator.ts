import type { Host } from "../host/host.ts";
import type { StateMachine } from "./machine.ts";

/** How long the CI validator waits for a commit's first check to appear, in milliseconds. */
export const CHECKS_APPEAR_LIMIT = 60_000;

/** How long the CI validator waits for a commit's checks to finish once they have appeared, in milliseconds. */
export const CHECKS_FINISH_LIMIT = 30 * 60_000;

/** A shell command that did not exit 0. */
export interface CommandFailure {
  readonly kind: "command";
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** The exact command that ran. */
  readonly command: string;
  /** What the command exited with. */
  readonly exitCode: number;
  /** The branch's head commit when it ran. */
  readonly commit: string;
}

/** CI checks that failed, or that gave no verdict. */
export interface CiFailure {
  readonly kind: "ci";
  /** The validator's name, a key in the machine's `validators`. */
  readonly validator: string;
  /** The commit whose checks were read. */
  readonly commit: string;
  /** The GitHub run ids whose failed logs can be read, each once. Empty when CI gave no verdict. */
  readonly runIds: readonly string[];
  /** What went wrong in words, such as the failed checks' names or that the commit has no checks. */
  readonly reason: string;
}

/** One validator that did not pass, holding what is needed to look into it but never its output (ADR-0009). */
export type ValidatorFailure = CommandFailure | CiFailure;

/** What `runValidators` needs to judge a station. */
export interface RunValidatorsOptions {
  /** The state machine that defines the station and its validators. */
  readonly machine: StateMachine;
  /** The station that reported pass, a key in the machine's `stations`. */
  readonly station: string;
  /** The branch whose head commit is judged. */
  readonly branch: string;
  /** The host the commands run and the wait for CI goes through. */
  readonly host: Host;
}

/**
 * Judge a station that reported pass by running every validator it names, in
 * order. Call it before following the station's pass transition. Runs the
 * validators' commands in the project root, and waits for the PR's CI checks.
 *
 * @param options The machine, the station, the branch and the host.
 * @returns Every validator that failed, in the order they ran. Empty when the station's pass stands.
 */
export async function runValidators(options: RunValidatorsOptions): Promise<readonly ValidatorFailure[]> {
  throw new Error("not implemented");
}
