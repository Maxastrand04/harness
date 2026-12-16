/**
 * Read the message out of whatever a `catch` caught, for putting it into text for the user.
 *
 * @param error The caught value, which may not be an `Error`.
 * @returns The error's message, or the value as text.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A station names a runner the runner table has no entry for. */
export class UnknownRunnerError extends Error {
  /** The runner name the table lacks. */
  readonly runner: string;

  /**
   * Build the error for a missing runner.
   *
   * @param runner The runner name the table lacks.
   */
  constructor(runner: string) {
    super(`No runner named "${runner}" in the runner table`);
    this.name = "UnknownRunnerError";
    this.runner = runner;
  }
}

/** The branch already has a run that has not ended. */
export class RunInProgressError extends Error {
  /** The branch whose run has not ended. */
  readonly branch: string;

  /**
   * Build the error for a branch that is still running or halted.
   *
   * @param branch The branch whose run has not ended.
   */
  constructor(branch: string) {
    super(`Branch "${branch}" already has a run that has not ended`);
    this.name = "RunInProgressError";
    this.branch = branch;
  }
}

/** The branch has no run waiting for an answer. */
export class NoHaltedRunError extends Error {
  /** The branch with no halted run. */
  readonly branch: string;

  /**
   * Build the error for a branch with nothing to answer.
   *
   * @param branch The branch with no halted run.
   */
  constructor(branch: string) {
    super(`Branch "${branch}" has no run waiting for an answer`);
    this.name = "NoHaltedRunError";
    this.branch = branch;
  }
}

/** The branch's head commit moved since the run last saw it (ADR-0007). */
export class HeadMovedError extends Error {
  /** The branch whose head moved. */
  readonly branch: string;
  /** The head commit the snapshot holds. */
  readonly expected: string;
  /** The head commit the branch has now. */
  readonly actual: string;

  /**
   * Build the error for a branch whose head no longer matches the snapshot.
   *
   * @param branch The branch whose head moved.
   * @param expected The head commit the snapshot holds.
   * @param actual The head commit the branch has now.
   */
  constructor(branch: string, expected: string, actual: string) {
    super(`Branch "${branch}" head is ${actual}, but the run last saw ${expected}`);
    this.name = "HeadMovedError";
    this.branch = branch;
    this.expected = expected;
    this.actual = actual;
  }
}

/** A run was started without a value for an input its machine requires (ADR-0012). */
export class MissingInputError extends Error {
  /** The required input the run was not given. */
  readonly input: string;

  /**
   * Build the error for a missing required input.
   *
   * @param input The required input the run was not given.
   */
  constructor(input: string) {
    super(`The run needs a value for the required input "${input}"`);
    this.name = "MissingInputError";
    this.input = input;
  }
}

/** A run was started with a value for an input its machine does not declare (ADR-0012). */
export class UnknownInputError extends Error {
  /** The input the machine does not declare. */
  readonly input: string;

  /**
   * Build the error for an undeclared input.
   *
   * @param input The input the machine does not declare.
   */
  constructor(input: string) {
    super(`The state machine declares no input named "${input}"`);
    this.name = "UnknownInputError";
    this.input = input;
  }
}

/** A machine's `start` or a station's `next` names a station the machine does not define. */
export class UnknownStationError extends Error {
  /** The station name the machine lacks. */
  readonly station: string;

  /**
   * Build the error for a missing station.
   *
   * @param station The station name the machine lacks.
   */
  constructor(station: string) {
    super(`No station named "${station}" in the state machine`);
    this.name = "UnknownStationError";
    this.station = station;
  }
}
