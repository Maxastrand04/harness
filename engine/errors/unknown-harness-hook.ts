/** A station names a harness hook the state machine does not define. */
export class UnknownHarnessHookError extends Error {
  /** The harness hook name the machine lacks. */
  readonly harnessHook: string;

  /**
   * Build the error for a missing harness hook.
   *
   * @param harnessHook The harness hook name the machine lacks.
   */
  constructor(harnessHook: string) {
    super(`No harness hook named "${harnessHook}" in the state machine`);
    this.name = "UnknownHarnessHookError";
    this.harnessHook = harnessHook;
  }
}
