import type { Host } from "../host/host.ts";
import type { RunnerTable } from "../runner/runner.ts";
import type { Outcome, StateMachine } from "./machine.ts";

/** Where a run stopped moving, as `startRun` and `answerRun` report it. */
export interface RunEnd {
  /** How the run stopped. `halt` means it waits for an answer, or hit a visit limit. */
  readonly outcome: Outcome;
  /** The station the run stopped in. */
  readonly station: string;
  /** The question for the user, when `outcome` is `halt`. */
  readonly question: string | undefined;
}

/** What `startRun` needs to start a run. */
export interface StartRunOptions {
  /** The state machine to run. The snapshot keeps a copy of it. */
  readonly machine: StateMachine;
  /** The branch the run works on. Its snapshot is stored under this name. */
  readonly branch: string;
  /** Named values put into every station's prompt, such as the ticket number. */
  readonly inputs: Readonly<Record<string, string>>;
  /** The host the run saves, reads git and reports progress through. */
  readonly host: Host;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
}

/** What `answerRun` needs to continue a halted run. */
export interface AnswerRunOptions {
  /** The branch whose halted run to continue. */
  readonly branch: string;
  /** The user's answer to the halted station's question. */
  readonly answer: string;
  /** The host the run was saved through. */
  readonly host: Host;
  /** Every runner a station may name. */
  readonly runners: RunnerTable;
}

/**
 * Start a run of a state machine on a branch, and drive it station by station
 * until it ends or halts. Saves a snapshot and sends a progress update at
 * every transition.
 *
 * @param options The machine, branch, inputs, host and runner table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 * @throws {RunInProgressError} The branch already has a run that has not ended.
 */
export async function startRun(options: StartRunOptions): Promise<RunEnd> {
  throw new Error("not implemented");
}

/**
 * Give a halted run the user's answer, resume the halted station's runner
 * session with it (ADR-0010), and drive the run on until it ends or halts
 * again. Saves a snapshot and sends a progress update at every transition.
 *
 * @param options The branch, the answer, the host and runner table.
 * @returns Where the run stopped, and the question if it halted.
 * @throws {NoHaltedRunError} The branch has no run, or its run is not waiting for an answer.
 * @throws {HeadMovedError} The branch's head commit differs from the snapshot's.
 * @throws {UnknownRunnerError} A station's runner or rerun runner is not in the runner table.
 */
export async function answerRun(options: AnswerRunOptions): Promise<RunEnd> {
  throw new Error("not implemented");
}
