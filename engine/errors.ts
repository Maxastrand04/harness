/** A station names a runner the runner table has no entry for. */
export class UnknownRunnerError extends Error {
  readonly runner: string;
  constructor(runner: string) {
    super(`No runner named "${runner}" in the runner table`);
    this.name = "UnknownRunnerError";
    this.runner = runner;
  }
}

/** The branch already has a run that has not ended. */
export class RunInProgressError extends Error {
  readonly branch: string;
  constructor(branch: string) {
    super(`Branch "${branch}" already has a run that has not ended`);
    this.name = "RunInProgressError";
    this.branch = branch;
  }
}

/** The branch has no run waiting for an answer. */
export class NoHaltedRunError extends Error {
  readonly branch: string;
  constructor(branch: string) {
    super(`Branch "${branch}" has no run waiting for an answer`);
    this.name = "NoHaltedRunError";
    this.branch = branch;
  }
}

/** The branch's head commit moved since the run last saw it (ADR-0007). */
export class HeadMovedError extends Error {
  readonly branch: string;
  readonly expected: string;
  readonly actual: string;
  constructor(branch: string, expected: string, actual: string) {
    super(`Branch "${branch}" head is ${actual}, but the run last saw ${expected}`);
    this.name = "HeadMovedError";
    this.branch = branch;
    this.expected = expected;
    this.actual = actual;
  }
}
